// Scriptable: "Salva report auto"
// Saves Carburante's monthly report (spese-auto-AAAA-MM.html and .csv) in Files, iCloud Drive > Scriptable > Report auto,
// before ntfy.sh deletes the attachment (3 hours), then tells the car ("salvato AAAA-MM") so it stops sending it again.
// Run it from the iOS automation "CarPlay si disconnette" (Comandi > Automazione > Esegui script di Scriptable) and,
// if you like, from a daily one in the evening. It does nothing when there is no new report.
//
// CONFIG: the car's channel, the one in Carburante > Telefono (auto-...).
const CONFIG = {
  topic: "",
};

const fm = FileManager.iCloud();
const dir = fm.joinPath(fm.documentsDirectory(), "Report auto");
if (!fm.fileExists(dir)) fm.createDirectory(dir, true);

async function main() {
  if (!CONFIG.topic) throw new Error("Scrivi il canale dell'auto in CONFIG.topic");
  const req = new Request("https://ntfy.sh/" + CONFIG.topic + "-avvisi/json?poll=1&since=3h");
  const text = await req.loadString();
  const now = Date.now() / 1000;
  const saved = [], months = {};
  const idsFile = fm.joinPath(dir, ".salvati.json");
  let ids = [];
  if (fm.fileExists(idsFile)) { try { ids = JSON.parse(fm.readString(idsFile)) || []; } catch (e) { ids = []; } }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let m;
    try { m = JSON.parse(line); } catch (e) { continue; }
    const a = m.attachment;
    if (!a || !a.url || !/^spese-auto-\d{4}-\d{2}\.(html|csv)$/.test(a.name || "")) continue;
    if (a.expires && a.expires < now) continue;
    if (ids.indexOf(m.id) >= 0) continue;           // this message's file is already in the folder
    const file = fm.joinPath(dir, a.name);
    const data = await new Request(a.url).load();
    fm.write(file, data);
    saved.push(a.name);
    ids.push(m.id);
    const key = a.name.match(/(\d{4}-\d{2})/)[1];
    if (a.name.endsWith(".html")) months[key] = true;
  }
  fm.writeString(idsFile, JSON.stringify(ids.slice(-50)));
  for (const key of Object.keys(months)) {
    const ack = new Request("https://ntfy.sh/" + CONFIG.topic);
    ack.method = "POST";
    ack.body = "salvato " + key;
    await ack.loadString();
  }
  if (saved.length) {
    const n = new Notification();
    n.title = "Report auto salvato";
    n.body = saved.join(", ") + " in File > iCloud Drive > Scriptable > Report auto";
    await n.schedule();
  }
  return saved;
}

const out = await main();
Script.setShortcutOutput(out.length ? "Salvati: " + out.join(", ") : "Nessun report nuovo");
Script.complete();
