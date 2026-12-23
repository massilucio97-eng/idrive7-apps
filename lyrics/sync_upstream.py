#!/usr/bin/env python3
"""Bring Testi (lyrics/apps/mas_testi) up to Aref's Car Lyrics, keeping our changes.

    python3 lyrics/sync_upstream.py <clone of arefahmad/idrive7-apps> <our version, e.g. 1.1.0>

Copies upstream's kit to lyrics/kit and apps/aref_carlyrics to lyrics/apps/mas_testi (our README.md and LICENSE
kept), then applies again:
  - kit: build.py's --omit-sdk and the CJK / Arabic atlases left out of non-Chinese builds; sheet.js in Italian;
  - main.js: the Italian strings (STRINGS; the ones not found are listed: translate them by hand) and the homepage;
  - app.json: ours (id, title, vendor, description), upstream's settings and buttons in Italian, no HUD or
    translation settings; settings or buttons with no Italian are listed.
It prints what to look at; review `git diff` before committing.
"""
import json
import os
import re
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.join(HERE, 'apps', 'mas_testi')

STRINGS = [
    ("'Paused'", "'In pausa'"),
    ("'Timed from the song change'", "'Tempo dal cambio di canzone'"),
    ("'Lyrics (not synced to the song)'", "'Testo (non sincronizzato con la canzone)'"),
    ("'Play a song on your phone'", "'Fai partire una canzone dal telefono'"),
    ("'Apple Music over CarPlay, or any app over Bluetooth. The lyrics show up here.'",
     "'Apple Music con CarPlay, o qualsiasi app via Bluetooth. Il testo compare qui.'"),
    ("label: 'Car Lyrics', value: 'Nothing playing'", "label: 'Testi', value: 'Nessuna musica'"),
    ("small: ['Car Lyrics', 'Nothing playing']", "small: ['Testi', 'Nessuna musica']"),
    ("label: 'Now playing',", "label: 'In riproduzione',"),
]
SHEET = [
    ("title: title || 'Settings',", "title: title || 'Impostazioni',"),
    ("r.text('Version ' + version", "r.text('Versione ' + version"),
    ("this.open ? 'Back' : 'Done'", "this.open ? 'Indietro' : 'Fatto'"),
    ("46, 'Close', this.controller", "46, 'Chiudi', this.controller"),
]
BUILD = [
    ("def build(app_id, language='en'):", "def build(app_id, language='en', omit_sdk=False):"),
    ("    os.makedirs(os.path.join(src, 'node_modules', 'oap-sdk'))\n",
     "    if not omit_sdk:\n        os.makedirs(os.path.join(src, 'node_modules', 'oap-sdk'))\n"),
    ("""    for f in os.listdir(kr):
        p = os.path.join(kr, f)
        if os.path.isdir(p):
            shutil.copytree(p, os.path.join(src, 'javascript', 'kit', f))""",
     """    # massilucio97-eng: the CJK and Arabic atlases and the zh-CN tables only where they are needed: each app's
    # folder on the car has a small quota, code included; a missing atlas falls back to 'label'
    skip = () if language == 'zh-CN' else ('cjk.json', 'arabic.json', 'OFL-NotoSansSC.txt', 'locales')
    for f in os.listdir(kr):
        p = os.path.join(kr, f)
        if f in skip:
            continue
        if os.path.isdir(p):
            shutil.copytree(p, os.path.join(src, 'javascript', 'kit', f), ignore=shutil.ignore_patterns(*skip) if skip else None)"""),
    ("""    shutil.copy(os.path.join(SDK, 'index.js'), os.path.join(src, 'node_modules', 'oap-sdk', 'index.js'))
    shutil.copy(os.path.join(SDK, 'package.json'), os.path.join(src, 'node_modules', 'oap-sdk', 'package.json'))""",
     """    if not omit_sdk:   # massilucio97-eng: --omit-sdk, mgu-deploy links the head unit's own oap-sdk
        shutil.copy(os.path.join(SDK, 'index.js'), os.path.join(src, 'node_modules', 'oap-sdk', 'index.js'))
        shutil.copy(os.path.join(SDK, 'package.json'), os.path.join(src, 'node_modules', 'oap-sdk', 'package.json'))"""),
    ("""    parser.add_argument('apps', nargs='*')
    args = parser.parse_args()""", """    parser.add_argument('--omit-sdk', action='store_true')
    parser.add_argument('apps', nargs='*')
    args = parser.parse_args()"""),
    ("build(i, args.language)", "build(i, args.language, omit_sdk=args.omit_sdk)"),
]

SETTINGS = {
    'arrangement': ('Disposizione', {'full': 'Testo a tutta larghezza, copertina piccola in alto', 'side': 'Copertina grande, testo accanto'}),
    'style': ('Aspetto', {'glass': 'Vetro (Apple Music, iOS 26)', 'classic': 'Classico'}),
    'bg_motion': ('Sfondo in movimento', {'still': 'Fermo', 'drift': 'Movimento leggero', 'flow': 'Fluido (come Apple Music, usa più CPU)'}),
    'bg_speed': ('Velocità dello sfondo', {'slow': 'Lenta', 'normal': 'Normale', 'fast': 'Veloce', 'faster': 'Molto veloce'}),
    'cover_size': ('Dimensione copertina (disposizione con copertina grande)', {'small': 'Piccola', 'medium': 'Media', 'large': 'Grande'}),
    'lyrics_size': ('Dimensione del testo', {'small': 'Piccolo', 'medium': 'Medio', 'large': 'Grande', 'huge': 'Enorme'}),
    'controls_v2': ('Mostra indietro, play/pausa e avanti (CarPlay li ignora)', None),
    'word_highlight': ('Accendi le parole mentre vengono cantate', None),
    'theme': ('Colori', {'m_red': 'Rosso M', 'm_tricolour': 'Tricolore M', 'ice': 'Bianco ghiaccio', 'amber': 'Ambra notte'}),
    'offset': ('Anticipo / ritardo del testo', None),
    'probe_tab': ('Mostra la scheda Diagnosi (cosa manda l\'auto)', None),
    'hide_back_arrow': ('Nascondi la linguetta < di BMW a sinistra', None),
    'hide_status_bar': ('Tutto schermo: nascondi la barra in alto di BMW', None),
    'motion_pace': ('Fluidità del testo', {'auto': 'Automatica (60 al secondo in movimento, se l\'auto ce la fa)',
                                            'steady': 'Costante (30 al secondo, più leggera)', 'fast': 'Veloce (60 al secondo)'}),
    'skip_anim': ('Animazione al cambio di canzone', {'flip': 'Giro (la copertina si gira)', 'fade': 'Dissolvenza (più leggera per l\'auto)'}),
}
SHORT = {'controls_v2': 'Pulsanti di riproduzione', 'word_highlight': 'Parole accese', 'probe_tab': 'Scheda Diagnosi',
         'hide_back_arrow': 'Senza linguetta <', 'hide_status_bar': 'Senza barra in alto'}
BUTTONS = {'BTN_SETTINGS': 'Impostazioni', 'BTN_SYNC': 'La canzone è appena iniziata', 'BTN_PROBE': 'Diagnosi',
           'BTN_PAGE': 'Pagina successiva', 'BTN_MORE': 'Altro', 'BTN_SAVE': 'Salva rapporto'}
DESCRIPTION = ("Il testo sincronizzato della canzone che sta suonando (Apple Music o Spotify con CarPlay, Bluetooth o USB), "
               "a tutto schermo come in Apple Music: la copertina sfocata dietro, le parole che si accendono mentre vengono "
               "cantate. Testi da LRCLIB, copertine dalla ricerca iTunes di Apple; i testi già scaricati restano in memoria e "
               "si vedono anche offline. Non parte da sola: occupa memoria solo quando la apri. Solo lettura verso l'auto; "
               "internet dallo Store. Basata su Car Lyrics di Aref (arefahmad/idrive7-apps, MIT), versione {up}.")


def patch(path, pairs, what):
    s = open(path, encoding='utf-8').read()
    miss = []
    for a, b in pairs:
        if a in s:
            s = s.replace(a, b)
        elif b not in s:
            miss.append(a)
    open(path, 'w', encoding='utf-8').write(s)
    for a in miss:
        print('  ' + what + ': not found, check by hand: ' + a[:90].replace('\n', ' '))


def main():
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    up, version = os.path.abspath(sys.argv[1]), sys.argv[2]
    up_app = os.path.join(up, 'apps', 'aref_carlyrics')
    upj = json.load(open(os.path.join(up_app, 'app.json'), encoding='utf-8'))
    commit = subprocess.check_output(['git', '-C', up, 'rev-parse', '--short', 'HEAD']).decode().strip()
    print('Car Lyrics %s (commit %s) -> Testi %s' % (upj['version'], commit, version))

    # the kit
    shutil.rmtree(os.path.join(HERE, 'kit'))
    shutil.copytree(os.path.join(up, 'kit'), os.path.join(HERE, 'kit'), ignore=shutil.ignore_patterns('__pycache__'))
    patch(os.path.join(HERE, 'kit', 'tools', 'build.py'), BUILD, 'build.py')
    patch(os.path.join(HERE, 'kit', 'runtime', 'sheet.js'), SHEET, 'sheet.js')

    # the app: upstream's files, our README and LICENSE
    keep = {f: open(os.path.join(APP, f), 'rb').read() for f in ('README.md', 'LICENSE') if os.path.exists(os.path.join(APP, f))}
    shutil.rmtree(APP)
    shutil.copytree(up_app, APP)
    for f, b in keep.items():
        open(os.path.join(APP, f), 'wb').write(b)
    main_js = os.path.join(APP, 'main.js')
    patch(main_js, STRINGS, 'main.js')
    s = open(main_js, encoding='utf-8').read()
    s = re.sub(r"const HOMEPAGE = '[^']*';", "const HOMEPAGE = 'https://github.com/massilucio97-eng/idrive7-apps';", s)
    open(main_js, 'w', encoding='utf-8').write(s)

    # app.json
    a = upj
    a.update({'id': 'mas_testi', 'title': 'Testi', 'version': version, 'vendor': 'massilucio97-eng', 'loggingId': 'OAMT',
              'description': DESCRIPTION.format(up=upj['version'])})
    if 'startWidget' in a:
        a['startWidget']['name'] = 'Testi'
    for sc in a.get('screens', []):
        sc['title'] = 'Testi'
        out = []
        for b in sc.get('buttons', []):
            if b[0] not in BUTTONS:
                print('  button with no Italian: ' + json.dumps(b))
            out.append([b[0], BUTTONS.get(b[0], b[1])])
        sc['buttons'] = out
    out = []
    for st in a.get('settings', []):
        k = st['key']
        if k.startswith('hud_') or k == 'translation':
            continue
        if k not in SETTINGS:
            print('  setting with no Italian (kept in English): ' + k)
            out.append(st)
            continue
        lab, opts = SETTINGS[k]
        st['label'] = lab
        if opts:
            for o in st.get('options', []):
                if o[0] in opts:
                    o[1] = opts[o[0]]
                else:
                    print('  option with no Italian: %s = %s' % (k, o[0]))
        if k in SHORT:
            st['short'] = SHORT[k]
        out.append(st)
    a['settings'] = out
    json.dump(a, open(os.path.join(APP, 'app.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
    open(os.path.join(APP, 'app.json'), 'a').write('\n')

    # English strings in main.js that may be new (a hint, not a rule)
    s = open(main_js, encoding='utf-8').read()
    hints = sorted(h for h in set(re.findall(r"(?:say|message|cv\.text)\(\s*(?:cv,\s*Q,\s*)?'([A-Z][a-z][^']{6,})'", s))
                   if not re.search(r"[àèéìòù]|\b(il|la|di|che|una|con|non)\b", h))
    if hints:
        print('  English text still in main.js (look whether it shows on screen):')
        for h in hints:
            print('    ' + h)
    print('Now: update NOTICE.md (commit %s, version %s), build-test, review git diff.' % (commit, upj['version']))


if __name__ == '__main__':
    main()
