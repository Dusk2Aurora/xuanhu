# -*- coding: utf-8 -*-
"""把 Android 的 versionName / versionCode 对齐到 prototype/game.js 的 APP_VERSION。

版本号规则：
    versionName = APP_VERSION（如 1.61.7）
    versionCode = major * 10000 + minor * 100 + patch（1.61.7 → 16107）

versionCode 由版本号推导，保证随版本单调递增；若现有值更大则保留现有值。
"""
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GAME = os.path.join(ROOT, 'prototype', 'game.js')
GRADLE = os.path.join(ROOT, 'app', 'android', 'app', 'build.gradle')


def app_version():
    with open(GAME, encoding='utf-8') as fh:
        text = fh.read()
    match = re.search(r"const APP_VERSION = '([^']+)';", text)
    if not match:
        raise SystemExit('未找到 APP_VERSION')
    return match.group(1)


def version_code(version):
    parts = [int(x) for x in re.split(r'[.+-]', version) if x.isdigit()]
    while len(parts) < 3:
        parts.append(0)
    major, minor, patch = parts[0], parts[1], parts[2]
    return major * 10000 + minor * 100 + patch


def main():
    version = app_version()
    want_code = version_code(version)

    with open(GRADLE, encoding='utf-8') as fh:
        text = fh.read()

    current = re.search(r'versionCode\s+(\d+)', text)
    current_code = int(current.group(1)) if current else 0
    final_code = max(want_code, current_code + 1 if current_code >= want_code else want_code)

    text = re.sub(r'versionCode\s+\d+', 'versionCode %d' % final_code, text, count=1)
    text = re.sub(r'versionName\s+"[^"]*"', 'versionName "%s"' % version, text, count=1)

    with open(GRADLE, 'w', encoding='utf-8', newline='\n') as fh:
        fh.write(text)

    print('APP_VERSION %s → versionName "%s", versionCode %d' % (version, version, final_code))
    return 0


if __name__ == '__main__':
    sys.exit(main())
