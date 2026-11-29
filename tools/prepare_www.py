# -*- coding: utf-8 -*-
"""把 prototype/ 同步到 app/www（CI 与本地共用）。

- prototype/*.js、*.css 原样复制
- prototype/ui-v4.html → app/www/index.html
"""
import os
import shutil

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PROTO = os.path.join(ROOT, 'prototype')
DEST = os.path.join(ROOT, 'app', 'www')


def main():
    os.makedirs(DEST, exist_ok=True)
    count = 0
    for name in os.listdir(PROTO):
        if not name.endswith(('.js', '.css')):
            continue
        shutil.copy2(os.path.join(PROTO, name), os.path.join(DEST, name))
        count += 1
    entry = os.path.join(PROTO, 'ui-v4.html')
    if os.path.exists(entry):
        shutil.copy2(entry, os.path.join(DEST, 'index.html'))
        count += 1
    print('同步 %d 个文件到 app/www' % count)


if __name__ == '__main__':
    main()
