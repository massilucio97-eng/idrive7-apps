# Carburante

The cheapest fuel stations around a chosen comune on the centre screen, from the official **MIMIT open data**
(Osservaprezzi carburanti, licence IODL 2.0): the prices in force at 8 in the morning, published every day.
iDrive 7 · package `mas_carburante` · needs internet from the Store (mgu-uplink).

- The ten cheapest stations: price, distance, brand; address, name and the day the price was reported.
- Settings: fuel (benzina, gasolio, GPL, metano), self / servito / either, zone (a comune), radius (3-20 km).
- The distance is from the centre of the chosen comune (the mean of its stations' coordinates): the car's own
  GPS position is not read yet.
- Only `www.mimit.gov.it` is asked. The two files are read line by line and only the stations within 25 km of
  the zone (and their prices) are kept, in the app's data folder (`zone.json`). Read only: nothing is written
  to the car.
- **Trips** (0.3.0): a trip ends at a pause of 10 minutes (the car switched off); its km, fuel (from the real
  consumption, else the tank gauge) and cost (at the last refuel's price) show on the main page for 6 hours and
  on the diary page, with the month's trips, km and spend.
- **Position from the iPhone** (0.4.0): an iOS Shortcuts automation ("when CarPlay connects": current location,
  then POST "lat;lon" to `https://ntfy.sh/<topic>`) gives the stations around you; the car reads that private topic
  (`phone.js`; the head unit's firewall drops incoming connections, so the phone cannot reach the car directly).
  The topic is random, made on the car and shown on the *Collega iPhone* page, never in this repository. Without a
  position of the last 60 minutes, the zone in the settings is used, as before.

## Prezzi in salita o in calo (0.6.0)

Every day's prices of the stations around are kept 15 days (`storico.json`). The line under the status compares
them with the day before: when a fifth of the stations raised their price (twice as many as lowered it) the others
usually follow within 1-3 days, so *fill up today*; when as many lowered it, *wait 1-2 days if the range allows*;
otherwise the week's median drift, or *stable*. The first advice comes the day after the first download. With the
range under twice the range notice and prices rising: one notification a day (setting *Avvisami se i prezzi salgono*).
It is an estimate from the stations' own moves, not a forecast.

## Benvenuto (0.7.0)

When you get in (the head unit starting, the car woken up, the driver's door opened; at most once every 15 minutes,
never while driving) four large cards cover the centre screen for 8 s: the weather (Open-Meteo, CC BY 4.0), the
range with the real km/l, the prices around (rising, falling, or the cheapest), the last trip. A tap or the
controller closes it. With prices rising or the range under the notice's threshold, Ambient config (if installed, its
"Redline shift flash" setting on) flashes the lights orange twice. Settings: *Benvenuto sullo schermo*, *Luci
ambiente arancioni*. The screen is a layer of its own over the whole output (fuel/fullview.js, from IPTV).

## Riepilogo spese del mese (0.8.0)

The trips grouped by street of departure and street of arrival, the refuels and the totals (fuel, km, cost per km,
real km/l), as a page (Condividi → Stampa → PDF on the phone) and a CSV (";", Italian decimals), sent as ntfy
attachments on `<topic>-avvisi`: at the first start of a month for the month before (setting *Riepilogo spese*), or
with *Invia il riepilogo di questo mese* on the diary page. ntfy.sh keeps an attachment 3 hours.

The streets come from the phone: the Shortcut "CarPlay si connette" sends `lat;lon;via;città` (departure), a second
one "CarPlay si disconnette" sends `fine;lat;lon;via;città` (arrival). The car reads the channel's last 12 hours; a
trip without its arrival takes the next trip's departure. Places on the same street within a distance (setting, default 300 m) are one place, the house numbers shown as a
range ("Corso Francia 120-145, Collegno"); far apart on a long street, two places. Addresses are kept only in the car's diary and in the
attachments (whoever has the channel or the attachment's link can read them).

## Portami lì (0.9.0)

A tap on a station (when no refuel is waiting for its station) sends a notification to the phone (`<topic>-avvisi`):
a tap on it opens Waze navigating there (buttons: Waze, Apple Maps), and CarPlay shows the route.

## Log al telefono (0.9.2)

On "Collega iPhone", *Invia i log dell'app al telefono* sends the app's last 600 log lines as a text file to the
ntfy app (channel `-avvisi`), to forward when something does not work.

## Costo reale del pieno (0.10.0)

Stations are sorted by what a full tank really costs: the price times the litres to fill (the tank, setting *Capacità
del serbatoio*, minus what is in it, from the car) plus the road there and back (straight line x 1.35, at the real
consumption, else 6.5 l/100 km). Each row shows the full tank, the road's share and how much more than the first; the
first is marked ★ Conviene. Setting *Ordina i distributori per*: real cost (default) or price per litre only.

## Modalità officina (0.11.0)

For when the car goes to a mechanic or a valet. *Modalità officina* on the main screen opens the screen OFFICINA:
set a 4-digit PIN once (typed twice; the car keeps only salt + PBKDF2 of it), then *Attiva la modalità officina*, or from
the phone: a Shortcut (Siri) that POSTs `officina on` to `https://ntfy.sh/<topic>` (`officina off` turns it off).

While on:
- Carburante hides the diary, the trips and the phone's page; IPTV stops playing, ignores its phone remote and shows only
  a PIN keypad. BMW's own menus are not touched: use the iDrive's Guest profile for contacts and navigation. Whoever
  knows mgu-store can still disable the apps: it is a privacy lock, not an anti-theft.
- The trip is recorded from the car's signals: km, top speed and when, minutes moving, minutes over the setting
  *Modalità officina: avvisami sopra* (default 90 km/h), fuel used. No route: the car's GPS is not read.
- A wrong PIN (here or in IPTV) is a notification; after 3 the keypad stops for 5 minutes.

Off: the PIN (Carburante or IPTV), `officina off` from the phone, or by itself (setting *disattivala da sola quando il mio
iPhone si ricollega*): once the iPhone has gone (a "CarPlay si disconnette" message after the mode went on, or the car
offline 5 minutes, its hotspot gone with the phone), the next "CarPlay si connette" turns it off. Turned on with the
phone connected, it stays on while the phone stays. Then the report goes to the phone (ntfy, channel `-avvisi`), kept
until the car has internet.

The lock is shared through `/dev/shm/mgu-officina.json` (and each app's own `officina.json`, so it survives a restart);
`fuel/officina.js` and IPTV's `lib/officina.js` are the same file.

## The monthly report on the phone (0.11.1, 0.11.2)

ntfy.sh keeps an attachment 3 hours. `extras/report_salva.js` (Scriptable, "Salva report auto", run by the iOS
automation "CarPlay si disconnette") saves the report's HTML and CSV in Files (iCloud Drive > Scriptable > Report auto)
and posts `salvato AAAA-MM` to the car's channel. Once the car has heard that word once, from the 1st to the 10th it sends
the month before again every 6 hours until the phone says it saved it. `report` from the phone (or the diary's button)
sends a month's report again at any time: `report`, `report novembre`, `report questo`, `report 2026-10`.

## Litres from the engine, statistics, home widget (0.14.0)

**Each trip's litres from the engine unit** (`fuel/burn.js`): once a second while the engine runs, the engine unit
(DME 0x12) is asked how much fuel it is burning (UDS `22 5656`, else OBD `01 5E`, else `22 4521`), as Redline's and
Fuel Log's fuel.js do (cauliflowermossgrape/idrive7-apps, MIT). Only reading, through the kit's `ReadOnlyDiag`, which
refuses any service but 22 / 01 / 09 before it reaches the transport. When the unit's figure is stale the car's
injection signal (`CDS2.statusInjectionVolume`), with a factor learned against the unit, stands in; start-stop counts
0. A trip read for at least 60% of its km takes these litres (`how: 'motore'`) instead of the average consumption.
Settings: *Litri di ogni viaggio dalla centralina motore* (on).

**Statistics** (Diario > Statistiche): today, the week from Monday, the month, the year (euro, km, litres, l/100 km),
each against the same stretch of the period before, the month's average a day and the last 7 days. From the closed
trips, kept per day in `diary.days` (800 days; filled from the trips kept when a diary from before 0.14 is opened).

**Home-screen widget** (`startWidget`, kit/homewidget.js, Drive Recorder's layout): today's cost (with the trip under
way), the week and month, range and tank, with the tank as a bar.

## What a refuel cost (0.13.0)

After a refuel the tank gauge keeps rising for a while, a little at a time: every rise over the refuel's level within
15 km of it is now added to it (before, only a rise of 1.5 l between two readings, so 27 l put in showed as 18 l).
`pieno 50` (or `pieno 50,20 €`, `benzina 50`; 0.13.1: with the price, `pieno 58,41 a 1,859`) on the car's channel says what the last refuel cost: its litres become
the amount over the price of the station picked (the gauge's own figure is kept), and the level after it at least what
was there plus what went in. Read when the car is next online, if sent within 12 hours.

## The drawn main page (0.12.0)

The main page is drawn (`fuel/dash.js`, full screen as IPTV) instead of BMW's list: your car on the left (range
and the tank's bar, real km/l, the month's spending and €/km, the last trip), the stations in the middle (brand badge,
price, the full tank's real cost road included, "conviene" on the best; tap one to select it, again or *Portami lì* to
send it to the phone; a refuel found: tap where you filled up, or *Salta*), the zone's median price over 7 or 14
days on the right with the advice and the weather, and the buttons to Diario, Telefono, Officina and Aggiorna. The
iDrive controller moves over the same buttons. Text in Inter (OFL, `data/fonts`, as IPTV), the € in the kit's font.

