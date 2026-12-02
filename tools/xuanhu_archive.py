# -*- coding: utf-8 -*-
"""悬壶 本地存档脚本

只做两件事：
  1. 拉取 GitHub 上的最新源码（相当于 git pull）
  2. 把 GitHub Releases 里的所有安装包下载到本地「发给手机」文件夹

用法：
  python tools/xuanhu_archive.py pull      # 只拉源码
  python tools/xuanhu_archive.py sync      # 只同步安装包
  python tools/xuanhu_archive.py all       # 拉源码 + 同步安装包
  python tools/xuanhu_archive.py status    # 看本地与远程版本
"""
import base64
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TOOLS = os.path.join(ROOT, 'tools')
DEST_DEFAULT = os.path.join(os.path.expanduser('~'), 'Desktop', '发给手机')
MANIFEST = os.path.join(TOOLS, 'archive-manifest.json')
API = 'https://api.github.com'

REPO = os.environ.get('XUANHU_REPO', 'shuangyewu-9264/xuanhu')
TOKEN = os.environ.get('GITHUB_TOKEN', '')


def token():
    if TOKEN:
        return TOKEN
    path = os.path.join(TOOLS, '.github-token')
    if os.path.exists(path):
        return open(path, encoding='utf-8').read().strip()
    return ''


def headers():
    h = {'User-Agent': 'xuanhu-archive', 'Accept': 'application/vnd.github+json'}
    t = token()
    if t:
        h['Authorization'] = 'Bearer ' + t
    return h


def api(path, raw=False, timeout=180, attempts=3):
    url = path if path.startswith('http') else API + path
    h = headers()
    if raw:
        h['Accept'] = 'application/octet-stream'
    for attempt in range(attempts):
        try:
            req = urllib.request.Request(url, headers=h)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except Exception as exc:
            if attempt == attempts - 1:
                raise
            wait = min(30, 3 * (attempt + 1))
            print('    重试（%s，%d 秒后）' % (type(exc).__name__, wait))
            time.sleep(wait)


def download_file(urls, target, expect_size=None):
    """按候选地址逐个尝试，支持断点续传；返回 True/False。"""
    part = target + '.part'
    for attempt in range(3):
        for url in urls:
            try:
                have = os.path.getsize(part) if os.path.exists(part) else 0
                h = headers()
                h['Accept'] = 'application/octet-stream'
                if have:
                    h['Range'] = 'bytes=%d-' % have
                req = urllib.request.Request(url, headers=h)
                with urllib.request.urlopen(req, timeout=60) as resp:
                    mode = 'ab' if (have and resp.status == 206) else 'wb'
                    if mode == 'wb':
                        have = 0
                    chunk = 1 << 16
                    with open(part, mode) as fh:
                        while True:
                            buf = resp.read(chunk)
                            if not buf:
                                break
                            fh.write(buf)
                size = os.path.getsize(part)
                if expect_size and size != expect_size:
                    print('    大小不符（%d / %d），重试' % (size, expect_size))
                    os.remove(part)
                    continue
                os.replace(part, target)
                return True
            except Exception as exc:
                print('    %s 失败（%s）' % (url.split('/')[2], type(exc).__name__))
                time.sleep(3)
    if os.path.exists(part):
        os.remove(part)
    return False


def api_json(path):
    return json.loads(api(path).decode('utf-8'))


def project_version():
    path = os.path.join(ROOT, 'prototype', 'game.js')
    if not os.path.exists(path):
        return None
    m = re.search(r"const APP_VERSION = '([^']+)';", open(path, encoding='utf-8').read())
    return m.group(1) if m else None


def dest_dir():
    path = os.environ.get('XUANHU_ARCHIVE_DIR') or DEST_DEFAULT
    os.makedirs(path, exist_ok=True)
    return path


# ---------------------------------------------------------------- 拉源码

SYNC_DIRS = ['prototype', 'web', 'tools', 'docs']
SYNC_FILES = ['README.md', 'LICENSE', 'package.json', '.gitattributes']


def pull_source():
    print('拉取源码 %s@main …' % REPO)
    data = None
    try:
        data = api('/repos/%s/zipball/main' % REPO)
    except Exception as exc:
        print('  压缩包下载失败（%s），改用逐个文件' % type(exc).__name__)
    if data:
        import io
        import zipfile
        with zipfile.ZipFile(io.BytesIO(data)) as zf:
            names = zf.namelist()
            prefix = names[0].split('/')[0] + '/'
            count = 0
            for name in names:
                rel = name[len(prefix):]
                if not rel or name.endswith('/'):
                    continue
                if not (rel.startswith(tuple(d + '/' for d in SYNC_DIRS)) or rel in SYNC_FILES):
                    continue
                target = os.path.join(ROOT, rel.replace('/', os.sep))
                os.makedirs(os.path.dirname(target), exist_ok=True)
                with open(target, 'wb') as fh:
                    fh.write(zf.read(name))
                count += 1
        print('  同步 %d 个文件' % count)
    else:
        sync_via_api()
    print('  本地版本：%s' % (project_version() or '未知'))


def sync_via_api():
    tree = api_json('/repos/%s/git/trees/main?recursive=1' % REPO)
    wanted = [b for b in tree['tree'] if b['type'] == 'blob' and (
        b['path'].startswith(tuple(d + '/' for d in SYNC_DIRS)) or b['path'] in SYNC_FILES)]
    count = 0
    for blob in wanted:
        path = blob['path']
        dest = os.path.join(ROOT, path.replace('/', os.sep))
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        try:
            content = api_json('/repos/%s/contents/%s?ref=main' % (REPO, urllib.parse.quote(path)))
            with open(dest, 'wb') as fh:
                fh.write(base64.b64decode(content['content'].replace('\n', '')))
            count += 1
        except Exception as exc:
            print('    跳过 %s（%s）' % (path, type(exc).__name__))
    print('  同步 %d 个文件' % count)


# ---------------------------------------------------------------- 同步安装包

def load_manifest():
    if os.path.exists(MANIFEST):
        try:
            return json.load(open(MANIFEST, encoding='utf-8'))
        except Exception:
            pass
    return {'apks': {}, 'source': {}}


def save_manifest(data):
    json.dump(data, open(MANIFEST, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)


def version_key(tag):
    m = re.search(r'(\d+(?:\.\d+)*)', tag or '')
    if not m:
        return (0,)
    return tuple(int(x) for x in m.group(1).split('.'))


def sync_releases():
    folder = dest_dir()
    print('同步安装包到 %s' % folder)
    releases = api_json('/repos/%s/releases?per_page=100' % REPO)
    if not releases:
        print('  远程还没有 Release')
        return
    manifest = load_manifest()
    new_count = 0
    failed = []
    for rel in sorted(releases, key=lambda r: version_key(r.get('tag_name'))):
        tag = rel.get('tag_name') or ''
        ver = tag.lstrip('v') or 'unknown'
        asset = next((a for a in rel.get('assets', []) if a['name'].lower().endswith('.apk')), None)
        if not asset:
            continue
        target = os.path.join(folder, '悬壶-v%s.apk' % ver)
        if os.path.exists(target) and os.path.getsize(target) == asset['size']:
            continue
        print('  下载 %s（%.2f MB）…' % (tag, asset['size'] / 1048576))
        urls = [
            asset['browser_download_url'],
            'https://github.com/%s/releases/download/%s/%s' % (REPO, tag, asset['name']),
            asset['url'],
        ]
        if not download_file(urls, target, asset['size']):
            print('    下载失败，跳过（稍后重跑会再试）')
            failed.append(tag)
            continue
        manifest['apks'][tag] = {'file': os.path.basename(target), 'size': asset['size'],
                                 'published': rel.get('published_at')}
        new_count += 1

    versions = sorted(m['file'] for m in manifest['apks'].values())
    if versions:
        newest = os.path.join(folder, sorted(manifest['apks'].items(),
                                             key=lambda kv: version_key(kv[0]))[-1][1]['file'])
        import shutil
        shutil.copy2(newest, os.path.join(folder, '悬壶-最新.apk'))
        print('  最新：%s' % os.path.basename(newest))
    save_manifest(manifest)
    print('  新增 %d 个，本地共 %d 个版本' % (new_count, len(manifest['apks'])))
    if failed:
        print('  以下版本下载失败（网络问题，稍后重跑会继续）：%s' % '、'.join(failed))


# ---------------------------------------------------------------- 状态

def status():
    folder = dest_dir()
    local = sorted((n for n in os.listdir(folder) if re.match(r'^悬壶-v[\d.]+\.apk$', n)),
                   key=lambda n: version_key(n))
    print('本地源码版本：%s' % (project_version() or '未拉取'))
    print('本地安装包：%d 个' % len(local))
    if local:
        print('  最新：%s' % local[-1])
    try:
        rel = api_json('/repos/%s/releases/latest' % REPO)
        print('远程最新：%s（%s）' % (rel.get('tag_name'), rel.get('published_at', '')[:10]))
        newest_tag = rel.get('tag_name')
        local_keys = [version_key(n) for n in local]
        if newest_tag and version_key(newest_tag) not in local_keys:
            print('  → 远程有更新的版本，运行 sync 下载')
    except Exception as exc:
        print('远程查询失败：%s' % exc)


def main(argv):
    cmd = argv[1] if len(argv) > 1 else 'all'
    if cmd == 'pull':
        pull_source()
    elif cmd == 'sync':
        sync_releases()
    elif cmd == 'all':
        pull_source()
        sync_releases()
    elif cmd == 'status':
        status()
    else:
        print(__doc__)
        return 2
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
