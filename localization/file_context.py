"""共享原文件读取、编码和快照，保证各阶段使用同一份原文。"""
from __future__ import annotations

from dataclasses import dataclass
import hashlib
import io
from pathlib import Path
import tokenize
from typing import Literal

from .config import files_under


@dataclass(frozen=True)
class PublicFile:
    relative_path: str
    content_bytes: bytes
    sha256: str
    role: Literal['test', 'helper', 'resource']


@dataclass(frozen=True)
class PublicBundle:
    """一次读取的公测文件及资源，后续分析和组装共用这份快照。"""

    root: Path
    files: tuple[PublicFile, ...]


class SourceText:
    """解码原文并保留原编码，供提示词读取和组装写回复用。"""

    def __init__(self, raw: bytes, python=False):
        # Python编码声明与UTF-8 BOM会影响解码和字节位置，统一在此处理。
        self.encoding = tokenize.detect_encoding(io.BytesIO(raw).readline)[0] if python else 'utf-8'
        self.text = raw.decode(self.encoding)


def public_bundle(root, roots, extensions):
    root = Path(root).resolve(strict=True)
    roots = [Path(p).resolve(strict=True) for p in roots]
    if not roots or any(not p.is_dir() or not p.is_relative_to(root) for p in roots):
        raise ValueError('公测目录不存在或越界')
    files = {}
    for public in roots:
        for path in files_under(public):
            raw = path.read_bytes()
            role = 'test' if path.suffix in extensions else 'resource'
            if path.suffix == '.py' and not (path.name.startswith('test') or path.name.endswith('_test.py')):
                role = 'helper'
            name = path.relative_to(root).as_posix()
            files[name] = PublicFile(name, raw, hashlib.sha256(raw).hexdigest(), role)
    values = tuple(files[k] for k in sorted(files))
    return PublicBundle(root, values)


def source_snapshot(bundle):
    return {'root': str(bundle.root), 'files': {f.relative_path: f.sha256 for f in bundle.files}}


def create_snapshot(root, roots):
    """源工程与公测共用的快照结构，roots使用相对root的目录路径。"""
    root = Path(root).resolve(strict=True)
    roots = [Path(p).resolve(strict=True) for p in roots]
    if any(not p.is_dir() or not p.is_relative_to(root) for p in roots):
        raise ValueError('快照目录不存在或越界')
    return {'root': str(root), 'roots': [p.relative_to(root).as_posix() for p in roots],
            'files': {p.relative_to(root).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
                      for directory in roots for p in files_under(directory)}}


def snapshot_roots(snapshot):
    root = Path(snapshot['root']).resolve()
    return [(root / p).resolve() for p in snapshot.get('roots', ['.'])]


def check_snapshot(snapshot, *, roots=None):
    root = Path(snapshot['root'])
    roots = roots or snapshot_roots(snapshot)
    if any(not p.is_dir() or not p.is_relative_to(root) for p in roots):
        raise ValueError('SOURCE_CHANGED：快照目录不存在或越界')
    current = {p.relative_to(root).as_posix(): p for public in roots for p in files_under(public)}
    if set(current) != set(snapshot['files']):
        raise ValueError('SOURCE_CHANGED：输入文件清单变化')
    for name, digest in snapshot['files'].items():
        if hashlib.sha256(current[name].read_bytes()).hexdigest() != digest:
            raise ValueError('SOURCE_CHANGED：输入文件变化：' + name)


def prompt_files(analysis, paths):
    """分批与组装共用的完整原文视图，位置基于原工程。"""
    names = list(dict.fromkeys(paths))
    if any(name not in analysis['files'] or 'source' not in analysis['files'][name] for name in names):
        raise ValueError('提示词文件不属于当前分析快照')
    return [{'filePath': name, 'startLine': 1, 'source': analysis['files'][name]['source']} for name in names]
