#!/usr/bin/env python3
"""Bring Cockpit+ up to date with upstream (Hyperionism/idrive7-cockpit-plus), keeping it in Italian.

    git clone https://github.com/Hyperionism/idrive7-cockpit-plus /tmp/cockpit-upstream
    python3 cockpit/sync_upstream.py /tmp/cockpit-upstream [new-version]

What it does:
  1. copies upstream's app (apps/id7_cockpit_plus -> cockpit/apps/mas_cockpit_plus), vendor/, shared/, LICENSE;
  2. puts our changes back (PATCHES below, app.json fields, the 'it' language option);
  3. keeps our locales/it.json and lists the upstream strings (from zh-CN.json) it does not translate yet:
     add them to it.json, rebuild, commit.
A patch that no longer applies stops the script: look at what upstream changed there.
"""
import json
import os
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.join(HERE, 'apps', 'mas_cockpit_plus')
LOCALES = os.path.join(HERE, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'locales')

# (file in the app, or vendor/... from cockpit/, upstream text, our text)
PATCHES = [
    ('vendor/cauliflowermossgrape-idrive7-apps/kit/runtime/i18n.js',
     "    if (/^[a-z]{2}(?:[-_][a-z]{2})?$/.test(low) ||",
     "    if (/^it(?:[-_][a-z]{2})?$/.test(low) || /italian|italienisch|italiano/.test(low)) return 'it';    // the car in Italian: ours\n"
     "    if (/^[a-z]{2}(?:[-_][a-z]{2})?$/.test(low) ||"),
    ('units.js',
     "const fallbackPreset = (lang === 'zh-CN' || lang === 'zh-TW') ? METRIC_PRESET : US_PRESET;",
     "const fallbackPreset = (lang === 'zh-CN' || lang === 'zh-TW' || lang === 'it') ? METRIC_PRESET : US_PRESET;"),
    ('overlay_renderer.js',
     "const etaPrefix = eta.text ? (isZh ? (eta.text + ' ' + arriveWord) : ('ETA ' + eta.text)) : '';",
     "const etaPrefix = eta.text ? (isZh ? (eta.text + ' ' + arriveWord) : ((lang === 'it' ? 'Arrivo ' : 'ETA ') + eta.text)) : '';"),
    ('overlay_renderer.js',
     "        drawTextOutline(cv, tr('CABIN'), cx, 17, 11, '#9ab0c9', { font: 'bold', align: 'center' });",
     "        const cabLab = tr('CABIN'), cabSz = Math.max(8, Math.min(11, Math.floor(11 * (cv.w - 4) / Math.max(1, cv.textWidth(cabLab, 11, { font: 'bold' })))));\n"
     "        drawTextOutline(cv, cabLab, cx, 17, cabSz, '#9ab0c9', { font: 'bold', align: 'center' });"),
]


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    up = os.path.abspath(sys.argv[1])
    src_app = os.path.join(up, 'apps', 'id7_cockpit_plus')
    if not os.path.isfile(os.path.join(src_app, 'app.json')):
        sys.exit('%s is not a clone of idrive7-cockpit-plus' % up)
    old = json.load(open(os.path.join(APP, 'app.json'), encoding='utf-8'))
    it = open(os.path.join(LOCALES, 'it.json'), encoding='utf-8').read()

    shutil.rmtree(APP)
    shutil.copytree(src_app, APP)
    for d in ('vendor', 'shared'):
        shutil.rmtree(os.path.join(HERE, d), ignore_errors=True)
        shutil.copytree(os.path.join(up, d), os.path.join(HERE, d))
    shutil.copy(os.path.join(up, 'LICENSE'), os.path.join(HERE, 'LICENSE'))
    open(os.path.join(LOCALES, 'it.json'), 'w', encoding='utf-8').write(it)

    for name, a, b in PATCHES:
        p = os.path.join(HERE, name) if name.startswith('vendor/') else os.path.join(APP, name)
        s = open(p, encoding='utf-8').read()
        if a not in s:
            sys.exit('%s: patch no longer applies (upstream changed this line):\n  %s' % (name, a))
        open(p, 'w', encoding='utf-8').write(s.replace(a, b))

    p = os.path.join(APP, 'app.json')
    spec = json.load(open(p, encoding='utf-8'))
    upstream_version = spec['version']
    for k in ('id', 'title', 'description', 'repoLink', 'iconGlyph'):
        spec[k] = old[k]
    spec['version'] = sys.argv[2] if len(sys.argv) > 2 else old['version']
    notices = spec.get('bundleNotices') or []
    if notices:
        notices[0] = ('Cockpit+ (mas_cockpit_plus, fork italiano di Hyperionism/idrive7-cockpit-plus %s) - '
                      'GNU General Public License v3.0 (GPL-3.0, see LICENSE).' % upstream_version)
    for st in spec.get('settings', []):
        if st.get('key') == 'uiLanguage' and not any(o[0] == 'it' for o in st['options']):
            st['options'].insert(1, ['it', 'Italian'])
    json.dump(spec, open(p, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
    open(p, 'a').write('\n')

    zh = json.load(open(os.path.join(LOCALES, 'zh-CN.json'), encoding='utf-8'))
    tr = json.loads(it)
    missing = [k for k in zh if k not in tr]
    print('upstream %s -> mas_cockpit_plus %s' % (upstream_version, spec['version']))
    if missing:
        print('%d new strings to translate in it.json:' % len(missing))
        for k in missing:
            print('  ' + json.dumps(k, ensure_ascii=False))
    else:
        print('it.json translates every upstream string')


if __name__ == '__main__':
    main()
