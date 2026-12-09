// REMISE À ZÉRO DU MODULE STOCK APRÈS LES TESTS (09/12/2026, demandée par Yacine).
//   - les 17 produits repassent « pas encore comptés » (stock, stockMaj, stockSource à null) ;
//     le catalogue (nom, minimum, cible, unités…) n'est pas touché
//   - suppression de tout l'historique stock-mouvements, des commandes stock-commandes,
//     des demandes stock-demandes et des inventaires REÇUS stock-inventaires
//   - les inventaires programmés (statut "programme") sont gardés (ex. Wilfried 11/12)
// Une sauvegarde complète est écrite avant toute modification.
//
//   node --dns-result-order=ipv4first scripts/stock-remise-a-zero.js           → liste + sauvegarde, ne modifie rien
//   node --dns-result-order=ipv4first scripts/stock-remise-a-zero.js --appliquer
const fs = require("fs");
const BASE = "https://firestore.googleapis.com/v1/projects/belledonne-client/databases/belledonne-client/documents";
const appliquer = process.argv.includes("--appliquer");
const brut = v => v == null ? null : "stringValue" in v ? v.stringValue : "integerValue" in v ? Number(v.integerValue) : "doubleValue" in v ? v.doubleValue : "nullValue" in v ? null : "booleanValue" in v ? v.booleanValue : "arrayValue" in v ? (v.arrayValue.values || []).map(brut) : "mapValue" in v ? Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, x]) => [k, brut(x)])) : v;

(async () => {
  const cfg = JSON.parse(fs.readFileSync(process.env.HOME + "/.config/configstore/firebase-tools.json", "utf8"));
  const t = await (await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: cfg.tokens.refresh_token, client_id: "563584335869-fgrhgmd47bqnekij5i8b5pr03ho849e6.apps.googleusercontent.com", client_secret: "j9iVZfS8kkCEFUPaAeJV0sAi" }) })).json();
  if (!t.access_token) throw new Error("connexion Google refusée");
  const H = { Authorization: "Bearer " + t.access_token, "Content-Type": "application/json" };
  const lister = async col => { let docs = [], tok = ""; do { const j = await (await fetch(`${BASE}/${col}?pageSize=300${tok ? "&pageToken=" + tok : ""}`, { headers: H })).json(); docs = docs.concat(j.documents || []); tok = j.nextPageToken || ""; } while (tok); return docs; };

  const col = {};
  for (const c of ["stock-produits", "stock-mouvements", "stock-commandes", "stock-demandes", "stock-inventaires"]) col[c] = await lister(c);
  const sauvegarde = `${__dirname}/sauvegarde-stock-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  fs.writeFileSync(sauvegarde, JSON.stringify(col, null, 1));
  console.log("Sauvegarde :", sauvegarde);

  const aSupprimer = [
    ...col["stock-mouvements"], ...col["stock-commandes"], ...col["stock-demandes"],
    ...col["stock-inventaires"].filter(d => brut(d.fields.statut) !== "programme"),
  ];
  const gardes = col["stock-inventaires"].filter(d => brut(d.fields.statut) === "programme");
  const comptes = col["stock-produits"].filter(d => brut(d.fields.stock) !== null || brut(d.fields.stockMaj) !== null);
  console.log(`Produits à remettre « pas encore comptés » : ${comptes.length} (${comptes.map(d => brut(d.fields.nom) + "=" + brut(d.fields.stock)).join(", ")})`);
  console.log(`Documents à supprimer : ${aSupprimer.length}`);
  aSupprimer.forEach(d => { const f = d.fields; console.log("  -", d.name.split("/documents/")[1], brut(f.statut) || brut(f.type) || "", brut(f.produitNom) || brut(f.technicienNom) || brut(f.article) || ""); });
  console.log(`Inventaires programmés gardés : ${gardes.map(d => brut(d.fields.technicienNom) + " " + brut(d.fields.date) + " " + brut(d.fields.heure)).join(", ") || "aucun"}`);
  if (!appliquer) { console.log("\n(rien n'a été modifié : relancer avec --appliquer)"); return; }

  const writes = [
    ...comptes.map(d => ({ update: { name: d.name, fields: { stock: { nullValue: null }, stockMaj: { nullValue: null }, stockSource: { nullValue: null }, updatedAt: { stringValue: new Date().toISOString() } } },
      updateMask: { fieldPaths: ["stock", "stockMaj", "stockSource", "updatedAt"] }, currentDocument: { exists: true } })),
    ...aSupprimer.map(d => ({ delete: d.name })),
  ];
  for (let i = 0; i < writes.length; i += 400) {
    const r = await fetch(`${BASE}:commit`, { method: "POST", headers: H, body: JSON.stringify({ writes: writes.slice(i, i + 400) }) });
    if (!r.ok) throw new Error(`commit ${r.status} ${(await r.text()).slice(0, 300)}`);
  }
  console.log(`\nFait : ${comptes.length} produit(s) remis à « pas encore compté », ${aSupprimer.length} document(s) supprimé(s).`);
})().catch(e => { console.error("ECHEC", e.message); process.exit(1); });
