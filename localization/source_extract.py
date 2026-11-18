"""从上游函数、类和文件依赖查询定位源码范围。"""
from collections import deque
import logging
from os.path import commonprefix
from pathlib import Path, PurePosixPath
import posixpath
import re

from .config import SDK_LANGUAGES, files_under
from .codegraph import GraphError, symbol_key, symbol_identity
from .file_context import create_snapshot, check_snapshot

logger = logging.getLogger(__name__)


def analyze_source(root, language, graph):
    """供映射与提取复用的源函数记录，每条同时保留key、原文和原生节点。"""
    snapshot = create_snapshot(root, [root])
    graph.prepare(root, SDK_LANGUAGES[language])
    functions = []
    for node in graph.functions(root):
        content = graph.content(root, node=node)
        functions.append({'key': symbol_key(node), 'node': content['node'], 'source': content['source']})
    check_snapshot(snapshot)
    return {'root': str(root), 'language': language, 'functions': functions, 'snapshot': snapshot}


def extract_source(service, project, functions):
    inventory = service._source_analysis(project)
    root = Path(inventory['root'])
    graph = service.graph
    nodes = [row['node'] for row in inventory['functions']]
    pending, visited = deque(), set()
    sources, contents, owners, file_dependencies = {}, {}, {}, {}
    contents.update({symbol_identity(row['key']): {'node': row['node'], 'source': row['source']}
                     for row in inventory['functions']})
    project_files = [p.relative_to(root).as_posix() for p in files_under(root)]

    def source(file):
        if file not in sources:
            sources[file] = checked_file(graph, root, file)
        return sources[file]

    def content(key):
        identity = symbol_identity(key)
        if identity not in contents:
            contents[identity] = graph.content(root, node=key)
        return contents[identity]

    def owning_unit(node):
        identity = symbol_identity(node)
        if identity not in owners:
            owners[identity] = graph.location(root, node).get('container') or node
        return owners[identity]

    def dependency_files(file):
        if file not in file_dependencies:
            response = graph.call('getDependencies', root, level='file', input={'kind': 'file', 'filePath': file})
            file_dependencies[file] = {row['filePath'] for row in response.get('dependencies', [])}
        return file_dependencies[file]

    for function in functions:
        name = function['name']
        candidates = [node for node in nodes if symbol_identity(function) == symbol_identity(node)]
        if not candidates:
            raise ValueError('未找到入口函数：' + name)
        groups = {}
        for node in candidates:
            selector = owning_unit(node)
            unit = content(selector)
            partial = service.source == 'C#' and re.search(
                r'\bpartial\s+(?:class|struct|interface)\s+' + re.escape(selector['name']) + r'\b', unit['source'])
            identity = ((selector['name'], unit['source']) if partial
                        else symbol_identity(selector))
            groups.setdefault(identity, []).append((node, selector))
        if len(groups) != 1:
            raise ValueError('入口函数存在歧义：' + name)
        for node, selector in next(iter(groups.values())):
            pending.append((selector, True))

    result = {'entry_units': [], 'dependencies': {'project': [], 'external': []}}
    entry_ranges, dependency_ranges = {}, {}
    # 队列中的每项都是已确认的源码单元。文件查询只提供候选，不直接扩大交付范围。
    while pending:
        selector, entry = pending.popleft()
        identity = symbol_identity(selector)
        if identity in visited:
            continue
        visited.add(identity)
        unit = content(selector)
        spans = source_ranges(unit, source, project_files, service.source, root)
        destination = entry_ranges if entry else dependency_ranges
        for span in spans:
            key = (span['filePath'], span['startLine'], span['endLine'])
            destination[key] = span
        text = unit['source']
        identifiers = referenced_names(text, service.source)
        candidates = {}
        members = [node for node in nodes if any(
            node['filePath'] == span['filePath'] and span['startLine'] <= node['startLine'] <= span['endLine']
            for span in spans)]
        function_references = set()
        for member in members:
            body = content(member)['source']
            clean_body = code_text(body, service.source)
            if service.source == 'Python':
                body_start = clean_body.find(':')
            else:
                body_start = clean_body.find('{')
                if body_start < 0:
                    body_start = clean_body.find('=>')
            # 抽象方法只有声明。声明中的方法名不能充当调用另一实现的证据。
            calls = set(re.findall(r'\b([A-Za-z_]\w*)\s*\(', clean_body[body_start + 1:])) if body_start >= 0 else set()
            if body_start >= 0:
                function_references.update(referenced_names(clean_body[body_start + 1:], service.source))
            for target in graph.callees(root, member)['functions']:
                if target['name'] in calls:
                    candidates[symbol_identity(target)] = target
        if unit['node']['kind'] in {'class', 'struct', 'interface'}:
            dependencies = graph.call('getDependencies', root, level='class', input=graph.key(selector))
            for target in dependencies.get('dependencies', []):
                if target['name'] in identifiers:
                    candidates[symbol_identity(target)] = target

        for span in spans:
            file = span['filePath']
            file_source = source(file)
            # 导入只作为名称解析上下文，不能据此把导入文件的全部定义纳入计划。
            imports = import_context(file_source, service.source)
            if service.source == 'Python':
                for original_name, alias in re.findall(r'\b(\w+)\s+as\s+(\w+)', imports):
                    if alias in identifiers:
                        identifiers.add(original_name)
            files = set(dependency_files(file))
            files.add(file)
            if service.source == 'C++':
                files.update(local_includes(file, file_source, project_files))
            for node in nodes:
                if node['filePath'] not in files:
                    continue
                target = owning_unit(node)
                # 类成员调用必须关联其所属类型；独立函数按实际引用名称筛选。
                same_unit = symbol_identity(target) == symbol_identity(node)
                if ((not same_unit and target['name'] in identifiers)
                        or (same_unit and node['name'] in function_references)):
                    candidates[symbol_identity(target)] = target
            # 没有方法的类型也可能是必要依赖。文本仅提供检索key，范围由上游节点确认。
            for dependency_file in files:
                dependency_source = source(dependency_file)
                clean = code_text(dependency_source, service.source)
                for match in re.finditer(r'\b(?:class|struct|interface)\s+([A-Za-z_]\w*)', clean):
                    if match[1] in identifiers:
                        target = {'name': match[1], 'filePath': dependency_file,
                                  'startLine': dependency_source[:match.start()].count('\n') + 1}
                        try:
                            content(target)
                        except GraphError as exc:
                            if exc.code != 'NODE_NOT_FOUND':
                                raise
                            # 未索引头文件只保留可直接确认完整的一行声明，不扩大为整个头文件。
                            declaration = clean.splitlines()[target['startLine'] - 1]
                            if service.source == 'C++' and re.fullmatch(
                                    r'\s*(?:class|struct)\s+' + re.escape(match[1]) + r'\s*\{[^{}]*\};\s*', declaration):
                                line = target['startLine']
                                dependency_ranges[(dependency_file, line, line)] = {
                                    **target, 'endLine': line}
                            else:
                                logger.warning('上游未索引依赖声明，无法确认完整范围：%s', target)
                            continue
                        candidates[symbol_identity(target)] = target
            if service.source == 'Python':
                for parent in PurePosixPath(file).parents:
                    initializer = (parent / '__init__.py').as_posix()
                    if parent != PurePosixPath('.') and initializer in project_files:
                        initialization = source(initializer)
                        dependency_ranges[(initializer, 1, len(initialization.splitlines()))] = file_range(
                            initializer, initializer, initialization)
                        initialization_names = referenced_names(initialization, service.source)
                        for node in nodes:
                            if node['filePath'] == initializer or (
                                    node['name'] in initialization_names
                                    and node['filePath'] in dependency_files(initializer)):
                                candidates[symbol_identity(node)] = node
            for line, code in enumerate(file_source.splitlines(), 1):
                if code.strip() and code in imports.splitlines():
                    dependency_ranges[(file, line, line)] = {
                        'filePath': file, 'name': selector['name'], 'startLine': line, 'endLine': line}
            result['dependencies']['external'].extend(external_imports(file, file_source, service.source, project_files))
        for target in candidates.values():
            node = content(target)['node']
            if node['kind'] in {'function', 'method', 'constructor'}:
                target = owning_unit(node)
            pending.append((target, False))

    # 多个入口和依赖可能覆盖同一单元，入口优先，范围按原始坐标去重。
    result['entry_units'] = sorted(entry_ranges.values(), key=lambda r: (r['filePath'], r['startLine']))
    result['dependencies']['project'] = sorted(
        [span for key, span in dependency_ranges.items() if not any(
            span['filePath'] == entry['filePath'] and entry['startLine'] <= span['startLine']
            and span['endLine'] <= entry['endLine'] for entry in entry_ranges.values())],
        key=lambda r: (r['filePath'], r['startLine']))
    result['dependencies']['external'] = list({tuple(row.items()): row for row in result['dependencies']['external']}.values())
    for file, original in sources.items():
        if checked_file(graph, root, file) != original:
            raise ValueError('SOURCE_CHANGED：依赖遍历期间文件变化：' + file)
    check_snapshot(inventory['snapshot'])
    return result


def code_text(source, language):
    """屏蔽注释和字符串但保留行号，供候选名称过滤与上游key检索使用。"""
    strings = r'"""[\s\S]*?"""|\x27\x27\x27[\s\S]*?\x27\x27\x27|"(?:\\.|[^"\\])*"|\x27(?:\\.|[^\x27\\])*\x27'
    comments = r'\#[^\n]*' if language == 'Python' else r'//[^\n]*|/\*[\s\S]*?\*/'
    return re.sub(strings + '|' + comments, lambda match: re.sub(r'[^\n]', ' ', match[0]), source)


def referenced_names(source, language):
    return set(re.findall(r'\b[A-Za-z_]\w*\b', code_text(source, language)))


def import_context(source, language):
    patterns = {'Python': r'^\s*(?:from\s|import\s)', 'Java': r'^\s*import\s',
                'C#': r'^\s*(?:global\s+)?using\s', 'C++': r'^\s*#\s*include\s'}
    return '\n'.join(line for line in source.splitlines() if re.match(patterns[language], line))


def source_ranges(content, source, project_files, language, root):
    """普通单元采用SDK坐标，合并源码按原文逐段定位，不能定位时明确失败。"""
    node = content['node']
    span = {'filePath': node['filePath'], 'name': node.get('qualifiedName', node['name']),
            'startLine': node['startLine'], 'endLine': node['endLine']}
    original = source(node['filePath'])
    lines = original.splitlines()
    if not 1 <= span['startLine'] <= span['endLine'] <= len(lines):
        raise ValueError('上游源码范围无效：' + node['filePath'])
    merged = node['kind'] in {'class', 'struct', 'interface'} and (
        language == 'C++' or language == 'C#' and re.search(r'\bpartial\s+(?:class|struct|interface)\b', content['source']))
    if not merged:
        return [span]
    # 上游合并内容使用两个换行连接原文片段。以原文匹配恢复坐标，保持其项目归属判断。
    remaining = content['source'].strip()
    files = [node['filePath']] + [file for file in project_files
        if file != node['filePath'] and Path(file).suffix in {'.cs', '.h', '.hpp', '.hh', '.hxx', '.cc', '.cpp', '.cxx', '.c'}]
    spans, used = [], set()
    while remaining:
        first_line = remaining.split('\n', 1)[0]
        matches = []
        for file in files:
            # 先在本地原文中筛选，只有可能匹配的文件才通过HTTP核对。
            local = (root / file).read_bytes().decode('utf-8-sig')
            if first_line not in local:
                continue
            text = source(file)
            offset = text.find(first_line)
            while offset >= 0:
                shared = commonprefix([remaining, text[offset:]]).rstrip()
                if shared and (file, offset) not in used and (
                        len(shared) == len(remaining) or remaining[len(shared):].startswith('\n\n')):
                    matches.append((len(shared), file, offset))
                offset = text.find(first_line, offset + 1)
        if not matches:
            raise ValueError('无法从原文确认上游合并源码的位置：' + node['filePath'])
        longest = max(match[0] for match in matches)
        matches = [match for match in matches if match[0] == longest]
        primary = [match for match in matches if match[1] == node['filePath']
                   and source(match[1])[:match[2]].count('\n') + 1 == node['startLine']]
        if len(matches) > 1 and not primary:
            raise ValueError('上游合并源码的原文位置存在歧义：' + node['filePath'])
        length, file, offset = (primary or matches)[0]
        start = source(file)[:offset].count('\n') + 1
        spans.append({'filePath': file, 'name': span['name'], 'startLine': start,
                      'endLine': start + remaining[:length].count('\n')})
        used.add((file, offset))
        remaining = remaining[length:].lstrip()
    return spans


def checked_file(graph, root, file):
    path = (root / file).resolve(strict=True)
    if not path.is_file() or not path.is_relative_to(root):
        raise ValueError('上游源码文件越界：' + file)
    returned = graph.content(root, file=file)['source']
    original = path.read_bytes().decode('utf-8-sig')
    if original != returned.lstrip('\ufeff'):
        raise ValueError('SOURCE_CHANGED：上游文件原文不一致：' + file)
    return original


def file_range(file, name, source):
    return {'filePath': file, 'name': name, 'startLine': 1,
            'endLine': max(1, len(source.splitlines()))}


def local_includes(file, source, project_files):
    """补齐原文中明确写出的项目头文件；多处同名时保留查询缺口。"""
    results = set()
    clean = re.sub(r'/\*[\s\S]*?\*/', '', source)
    for marker, name in re.findall(r'^\s*#\s*include\s*([<"])([^>"\n]+)[>"]', clean, re.MULTILINE):
        relative = posixpath.normpath(posixpath.join(posixpath.dirname(file), name.replace('\\', '/')))
        if marker == '"' and relative in project_files:
            results.add(relative)
            continue
        matches = [path for path in project_files if path == name or path.endswith('/' + name)]
        if len(matches) == 1:
            results.add(matches[0])
    return sorted(results)


def external_imports(file, source, language, project_files):
    """按导入语句记录可明确判定的外部模块，复杂别名与动态导入留给日志。"""
    results = []
    modules = {Path(p).stem for p in project_files}
    modules.update(Path(p).parts[0] for p in project_files)
    patterns = {
        'Python': r'^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))',
        'Java': r'^\s*import\s+(?:static\s+)?([\w.]+)',
        'C#': r'^\s*(?:global\s+)?using\s+([\w.]+)\s*;',
        'C++': r'^\s*#\s*include\s*<([^>]+)>',
    }
    for line, text in enumerate(source.splitlines(), 1):
        match = re.match(patterns[language], text)
        if not match:
            continue
        name = next(value for value in match.groups() if value is not None)
        if language == 'C++' and local_includes(file, text, project_files):
            continue
        if name.startswith('.') or name.split('.')[0] in modules or name.split('.')[-1] in modules:
            continue
        if language in {'Java', 'C#'} and any(p.endswith(name.replace('.', '/') + '.java') for p in project_files):
            continue
        results.append({'name': name, 'import': text.strip(), 'filePath': file, 'startLine': line})
    return results
