// MISE EN LIGNE DU MODULE STOCK (09/12/2026) — création des données de départ en prod.
// CRÉATION SEULEMENT : un document qui existe déjà n'est jamais modifié (il est signalé).
//   - stock-produits : les 17 produits du catalogue rempli par Yacine (stock vide : le premier
//     inventaire fixe le stock de départ)
//   - kizeo-forms/inventaire-stock (formulaire 1225783) et kizeo-forms/reception-stock (1226259)
//   - config/stock (formulaires choisis pour les inventaires et les réceptions)
//
//   node --dns-result-order=ipv4first scripts/stock-init-prod.js
const fs = require("fs");
const BASE = "https://firestore.googleapis.com/v1/projects/belledonne-client/databases/belledonne-client/documents";
const catalogue = require(process.env.HOME + "/Desktop/belledonne-simulation/sim/stock-catalogue.json");
const enc = (v) => v === null || v === undefined ? { nullValue: null } : typeof v === "string" ? { stringValue: v } : typeof v === "number" ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v }) : typeof v === "boolean" ? { booleanValue: v } : Array.isArray(v) ? { arrayValue: { values: v.map(enc) } } : { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, enc(x)])) } };
const slug = s => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);

(async () => {
  const cfg = JSON.parse(fs.readFileSync(process.env.HOME + "/.config/configstore/firebase-tools.json", "utf8"));
  const t = await (await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: cfg.tokens.refresh_token, client_id: "563584335869-fgrhgmd47bqnekij5i8b5pr03ho849e6.apps.googleusercontent.com", client_secret: "j9iVZfS8kkCEFUPaAeJV0sAi" }) })).json();
  if (!t.access_token) throw new Error("connexion Google refusée");
  const H = { Authorization: "Bearer " + t.access_token, "Content-Type": "application/json" };
  const creer = async (col, id, obj) => {
    const r = await fetch(`${BASE}/${col}?documentId=${encodeURIComponent(id)}`, { method: "POST", headers: H, body: JSON.stringify({ fields: enc(obj).mapValue.fields }) });
    if (r.status === 409) return "existe déjà (laissé intact)";
    if (!r.ok) throw new Error(`${col}/${id} : ${r.status} ${(await r.text()).slice(0, 200)}`);
    return "créé";
  };
  const now = new Date().toISOString();
  let n = 0;
  for (const p of catalogue) {
    const res = await creer("stock-produits", slug(p.nom), { ...p, stock: null, stockMaj: null, stockSource: null, createdAt: now, updatedAt: now });
    if (res === "créé") n++; else console.log(`stock-produits/${slug(p.nom)} : ${res}`);
  }
  console.log(`stock-produits : ${n} créé(s) sur ${catalogue.length}`);
  console.log("kizeo-forms/inventaire-stock :", await creer("kizeo-forms", "inventaire-stock", { nom: "Inventaire stock", formId: "1225783", nature: "Inventaire stock", typeSortie: "pdf", actif: true,
    mapping: { refInterne: "reference_interne1", signature: "signature" }, naturesMission: [], clientsLies: [], createdAt: now }));
  console.log("kizeo-forms/reception-stock :", await creer("kizeo-forms", "reception-stock", { nom: "Réception stock", formId: "1226259", nature: "Réception stock", typeSortie: "pdf", actif: true,
    mapping: { refInterne: "reference_interne", signature: "signature" }, naturesMission: [], clientsLies: [], createdAt: now }));
  console.log("config/stock :", await creer("config", "stock", { inventaireFormDocId: "inventaire-stock", receptionFormDocId: "reception-stock", updatedAt: now }));
})().catch(e => { console.error("ECHEC", e.message); process.exit(1); });
