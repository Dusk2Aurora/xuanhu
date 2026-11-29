# -*- coding: utf-8 -*-
"""拆开 APK 核对里面 game.js 的版本号，防止 CI 打出旧包。"""
import re
import sys
import zipfile


def main():
    if len(sys.argv) < 3:
        print('用法: verify_apk.py <apk> <期望版本>')
        return 2
    apk, expect = sys.argv[1], sys.argv[2]
    with zipfile.ZipFile(apk) as zf:
        try:
            text = zf.read('assets/public/game.js').decode('utf-8', 'replace')
        except KeyError:
            print('APK 里没有 assets/public/game.js')
            return 1
    m = re.search(r"const APP_VERSION = '([^']+)';", text)
    got = m.group(1) if m else None
    print('APK 内版本: %s（期望 %s）' % (got, expect))
    return 0 if got == expect else 1


if __name__ == '__main__':
    sys.exit(main())
