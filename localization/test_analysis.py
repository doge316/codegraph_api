"""通过上游节点与调用关系识别公测，整理共享分析结果。"""
import base64
import os
from pathlib import Path
import re
import io
import tokenize

from .codegraph import CodeGraph, GraphError, symbol_identity, rebase_key
from .config import SDK_LANGUAGES, load_config, language as normalize_language
from .file_context import SourceText, public_bundle, source_snapshot, check_snapshot


EXTENSIONS = {'python': ('.py', '.pyi'), 'java': ('.java',), 'csharp': ('.cs',),
              'cpp': ('.c', '.cpp', '.cc', '.cxx', '.h', '.hpp', '.hh', '.hxx'), 'rust': ('.rs',)}


def reference_identity(ref):
    if not isinstance(ref, dict) or set(ref) != {'filePath', 'name', 'startLine'}:
        raise ValueError('用例必须包含filePath、name、startLine')
    return symbol_identity(ref)


def unit_reference(unit):
    return {key: unit[key] for key in ('filePath', 'startLine', 'endLine', 'startByte', 'endByte')}


def unit_identity(unit):
    return unit['filePath'], unit['startByte'], unit['endByte']


def _declaration_start(lines, node, language):
    """沿节点前的单行框架标记扩展位置，复杂声明保留给模型复核。"""
    start = node['startLine'] - 1
    marker = '@' if language in {'Python', 'Java'} else '[' if language == 'C#' else '#['
    while start > 0 and lines[start - 1].lstrip().startswith(marker) and not any(
            char in lines[start - 1] for char in '{};'):
        start -= 1
    return start


def _is_test(node, source, file, language):
    name = node['name']
    if language == 'Python':
        return bool(re.fullmatch(r'(?:test_.*|.*_test)\.py', Path(file).name)) and name.startswith('test') and not re.search(r'@\w*\.?fixture\b', source)
    if language == 'Java':
        return bool(re.search(r'@(?:[\w.]+\.)?(?:Test|ParameterizedTest|RepeatedTest|TestFactory|TestTemplate)\b', source))
    if language == 'C#':
        return bool(re.search(r'\[(?:[\w.]+\.)?(?:Fact|Theory|Test|TestCase|TestCaseSource|TestMethod|DataTestMethod)\b', source))
    if language == 'Rust':
        return bool(re.search(r'#\[\s*(?:[\w:]+::)?test\s*\]', source))
    return bool(re.search(r'\b(?:TEST|TEST_F|TEST_P|TYPED_TEST)\s*\(', source))


def import_bindings(line):
    """只接受可按绑定逐项核对的单行导入，复杂写法沿用完整原行。"""
    match = re.fullmatch(r'(\s*)(from\s+[\w.]+\s+import|import)\s+([^#;\n]+?)(\r?\n)?', line)
    if not match:
        return None
    bindings = [part.strip() for part in match[3].split(',')]
    if not all(re.fullmatch(r'[A-Za-z_]\w*(?:\.\w+)*(?:\s+as\s+[A-Za-z_]\w*)?', b) for b in bindings):
        return None
    return match[1], match[2], bindings, match[4] or ''


def code_names(text):
    try:
        return {token.string for token in tokenize.generate_tokens(io.StringIO(text).readline)
                if token.type == tokenize.NAME}
    except (tokenize.TokenError, IndentationError) as exc:
        raise ValueError('无法确认生成文件的词法结构') from exc


def binding_name(binding):
    parts = binding.split()
    return parts[-1] if len(parts) == 3 else binding.split('.')[0]


def loading_context(files, units, language):
    """保留函数外的加载上下文，未知调用通过共享批次规则提前交付。"""
    contexts = []
    for file, record in files.items():
        if 'source' not in record:
            continue
        lines = record['source'].splitlines(keepends=True)
        occupied = {line for unit in units if unit['filePath'] == file
                    for line in range(unit['startLine'], unit['endLine'] + 1)}
        if language == 'Python':
            # tokenize只提供原文中的逻辑行边界，不建立语法树。
            tokens, statements = [], []
            try:
                for token in tokenize.generate_tokens(io.StringIO(record['source']).readline):
                    if token.type in {tokenize.INDENT, tokenize.DEDENT, tokenize.NL,
                                      tokenize.COMMENT, tokenize.ENCODING, tokenize.ENDMARKER}:
                        continue
                    if token.type == tokenize.NEWLINE:
                        if tokens:
                            statements.append((tokens[0].start[0], token.end[0], tokens))
                        tokens = []
                    else:
                        tokens.append(token)
            except (tokenize.TokenError, IndentationError) as exc:
                raise ValueError('无法确认测试文件的加载范围：' + file) from exc
            for first, last, statement in statements:
                if any(line in occupied for line in range(first, last + 1)):
                    helpers = [unit for unit in units if unit['filePath'] == file and unit['kind'] != 'test'
                               and unit['startLine'] <= first <= unit['node']['startLine']]
                    values = [token.string for token in statement]
                    header = statement[0].string in {'def', 'async'}
                    header_tokens, depth = [], 0
                    for token in statement:
                        header_tokens.append(token)
                        if token.string in {'(', '[', '{'}:
                            depth += 1
                        elif token.string in {')', ']', '}'}:
                            depth -= 1
                        elif token.string == ':' and depth == 0:
                            break
                    # 单行函数冒号之后的调用属于函数正文，不能误当加载调用。
                    calls = sum(token.type == tokenize.NAME and following.string == '('
                                for token, following in zip(header_tokens, header_tokens[1:]))
                    annotation_level, depth, custom_annotation = None, 0, False
                    builtins = {'None', 'bool', 'int', 'float', 'str', 'bytes', 'object',
                                'list', 'dict', 'tuple', 'set', 'frozenset', 'complex'}
                    for token in header_tokens:
                        value = token.string
                        if value in {'(', '[', '{'}:
                            depth += 1
                        elif value in {')', ']', '}'}:
                            depth -= 1
                        if value == '->' or value == ':' and depth > 0:
                            annotation_level = depth
                        elif annotation_level is not None:
                            if depth < annotation_level or value in {',', '='} and depth == annotation_level:
                                annotation_level = None
                            elif token.type == tokenize.NAME and value not in builtins:
                                custom_annotation = True
                    safe_marker = values in [['@', 'staticmethod'], ['@', 'classmethod'], ['@', 'property']]
                    fixture_marker = values[:4] == ['@', 'pytest', '.', 'fixture'] or values[:2] == ['@', 'fixture']
                    if safe_marker or (fixture_marker and 'autouse' not in values and values.count('(') <= 1):
                        continue
                    # 辅助函数的默认实参、注解和装饰器也可能在导入时执行。
                    eager_header = header and (calls > 1 or custom_annotation)
                    if not helpers or not (eager_header or statement[0].string == '@'):
                        continue
                    if header:
                        contexts.append({'filePath': file, 'startLine': first, 'endLine': last,
                                         'source': ''.join(lines[first - 1:last]), 'eager': True})
                        continue
                if statement[0].string in {'from', 'import'} and not any(t.string == ';' for t in statement):
                    contexts.append({'filePath': file, 'startLine': first, 'endLine': last,
                                     'source': ''.join(lines[first - 1:last]), 'eager': False})
                    continue
                text = ''.join(lines[first - 1:last])
                executable = any(token.string == '(' for token in statement)
                values = [token.string for token in statement]
                if '=' in values:
                    rhs = statement[values.index('=') + 1:]
                    executable |= any(token.type == tokenize.NAME and token.string not in
                                      {'True', 'False', 'None'} for token in rhs)
                # 非定义的复合语句可能包含条件导入、循环或注册副作用。
                executable |= statement[0].string in {'if', 'for', 'while', 'with', 'try', 'match', '@'}
                contexts.append({'filePath': file, 'startLine': first, 'endLine': last,
                                 'source': text, 'eager': executable})
        else:
            for number, line in enumerate(lines, 1):
                if number in occupied or not line.strip():
                    continue
                clean = re.sub(r'"(?:\\.|[^"\\])*"|//.*', '', line).strip()
                if clean.startswith(('import ', 'using ', 'package ', '#include', '//', '/*', '*')):
                    continue
                contexts.append({'filePath': file, 'startLine': number, 'endLine': number,
                                 'source': line, 'eager': bool(re.search(r'\b\w+\s*\(', clean))})
    return contexts


def analyze_tests(test_directories, language, graph):
    """上游负责节点与调用查询，本地整理快照、测试标记和文件范围。"""
    name = normalize_language(language)
    graph = graph or CodeGraph(load_config()['codegraph'])
    directories = [test_directories] if isinstance(test_directories, (str, Path)) else list(test_directories)
    directories = list(dict.fromkeys(Path(p).resolve(strict=True) for p in directories))
    if not directories or any(not p.is_dir() for p in directories):
        raise ValueError('须提供原公测目录')
    if any(a != b and a.is_relative_to(b) for a in directories for b in directories):
        raise ValueError('测试目录不能相互嵌套')
    root = Path(os.path.commonpath(directories))
    if root in directories:
        root = root.parent
    root = next((p for p in [root, *root.parents] if p.name == 'target_project'), root)
    # 先固定文件内容，再核对上游原文，确保用例位置属于同一版本。
    bundle = public_bundle(root, directories, EXTENSIONS[SDK_LANGUAGES[name]])
    files, units, rows, evidence = {}, [], [], []
    for file in bundle.files:
        row = {'role': file.role, 'sha256': file.sha256}
        if file.relative_path.endswith(EXTENSIONS[SDK_LANGUAGES[name]]):
            source = SourceText(file.content_bytes, name == 'Python')
            row.update(source=source.text, encoding=source.encoding)
        else:
            row['content'] = base64.b64encode(file.content_bytes).decode('ascii')
        files[file.relative_path] = row
    # 多个公测目录分别建索引，节点ID加目录前缀后再关联调用关系。
    by_id, callees = {}, {}
    for directory in directories:
        prefix = directory.relative_to(root)
        graph.prepare(directory, SDK_LANGUAGES[name])
        nodes = graph.functions(directory)
        for file, record in files.items():
            if 'source' not in record or not Path(file).is_relative_to(prefix):
                continue
            content = graph.content(directory, file=Path(file).relative_to(prefix).as_posix())
            if content['source'].lstrip('\ufeff') != record['source'].lstrip('\ufeff'):
                raise ValueError('SOURCE_CHANGED：上游原文与公测快照不一致')
        for node in nodes:
            file = (prefix / node['filePath']).as_posix()
            if file not in files or 'source' not in files[file]:
                continue
            source = files[file]['source']
            lines = source.splitlines(keepends=True)
            first = _declaration_start(lines, node, name)
            last = node.get('endLine', node['startLine'])
            if first < 0 or last > len(lines) or first >= last:
                raise ValueError('上游测试节点行号越界')
            start = len(''.join(lines[:first]).encode(files[file]['encoding']))
            end = len(''.join(lines[:last]).encode(files[file]['encoding']))
            text = ''.join(lines[first:last])
            test = _is_test(node, text, file, name)
            unit = {'filePath': file, 'startByte': start, 'endByte': end,
                    'startLine': first + 1, 'endLine': last, 'source': text,
                    'kind': 'test' if test else 'helper', 'name': node['name'],
                    'node': node}
            units.append(unit)
            graph_id = str(directory) + '|' + node['id']
            by_id[graph_id] = unit
            try:
                called = graph.callees(directory, node)
                located = graph.location(directory, node)
            except GraphError as exc:
                if exc.code != 'AMBIGUOUS_NODE':
                    raise
                called, located = {'functions': [], 'edges': []}, {}
            callees[graph_id] = called
            if test:
                ref = rebase_key(node, directory, root)
                container = located.get('container')
                scope = (graph.content(directory, node=container)['node'].get('qualifiedName', container['name'])
                         if container else '')
                rows.append({'case': ref, 'unit': unit_reference(unit),
                             'container': scope,
                             'interfaces': [], 'calls': [], 'test_calls': [],
                             'parameterization': 'dynamic', 'selector': file + ':' + str(node['startLine']),
                             'review': True, 'node_id': graph_id, 'graph_root': str(directory)})
    if not rows:
        raise ValueError('上游索引和测试标记未识别到公测用例')
    # 同行、嵌套或相交的节点无法按完整行独立选择，保守地将相关文件整体交付。
    atomic_files = set()
    for unit in units:
        for other in units:
            if unit is not other and unit['filePath'] == other['filePath'] and max(unit['startByte'], other['startByte']) < min(unit['endByte'], other['endByte']):
                atomic_files.add(unit['filePath'])
    for row in rows:
        calls = callees[row['node_id']]
        for target in calls['functions']:
            target_file = rebase_key(target, row['graph_root'], root)['filePath']
            match = next((u for u in units if u['filePath'] == target_file and
                          u['node']['name'] == target['name'] and u['node']['startLine'] == target['startLine']), None)
            if match and match['kind'] == 'test':
                row['test_calls'].extend(r['case'] for r in rows if r['unit'] == unit_reference(match))
            elif not match:
                row['interfaces'].append(target['name'])
            row['calls'].append({'consumer': target['name']})
        row['interfaces'] = sorted(set(row['interfaces']))
    for graph_id, calls in callees.items():
        for edge in calls['edges']:
            scope = graph_id.rsplit('|', 1)[0] + '|'
            owner, target = by_id.get(scope + edge['source']), by_id.get(scope + edge['target'])
            if owner and target:
                evidence.append({'owner': unit_reference(owner), 'target': unit_reference(target),
                                 'relation': 'calls', 'trigger': 'call', 'confirmed': True,
                                 'evidence': {'filePath': owner['filePath'], 'source': owner['source']}})
    snapshot = {**source_snapshot(bundle), 'roots': [p.relative_to(root).as_posix() for p in directories]}
    result = {'language': name, 'cases': rows, 'units': units, 'evidence': evidence,
              'files': files, 'snapshot': snapshot,
              'loading_context': loading_context(files, units, name),
              'atomic_files': sorted(atomic_files),
              'diagnostics': [{'code': 'UPSTREAM_LIMITED_ANALYSIS',
                               'message': '测试标记为候选识别，fixture、参数传递和初始化关联未由上游提供，保留待复核'}]}
    # 无法切分的文件中，各用例互相引用以复用已有同批约束与合批逻辑。
    for row in rows:
        if row['case']['filePath'] in atomic_files:
            row['test_calls'].extend(other['case'] for other in rows if other is not row and other['case']['filePath'] == row['case']['filePath'])
    check_snapshot(snapshot)
    return result


def required_units(analysis, cases):
    """保留辅助节点，沿上游调用边补齐需要的测试。"""
    selected = {unit_identity(row['unit']) for row in analysis['cases'] if row['case'] in cases}
    selected.update(unit_identity(u) for u in analysis['units'] if u['kind'] != 'test')
    while True:
        expanded = selected | {unit_identity(edge['target']) for edge in analysis['evidence'] if unit_identity(edge['owner']) in selected}
        if expanded == selected:
            return selected
        selected = expanded
