// ── MODULE STOCK : COMMANDES ET RÉCEPTION (08/12/2026) ─────────────────────
// Décisions de Yacine :
//   - « Commande passée » sur la page Stock : on coche les produits commandés (quantité en
//     unités de commande) et les demandes hors stock incluses, on choisit le technicien
//     qui réceptionne (compte Kizeo), choisi à chaque commande.
//   - Le formulaire Kizeo de réception part tout de suite, pré-rempli avec la commande.
//   - Réception : le stock de chaque produit monte de la quantité reçue. La commande est
//     close même si la livraison est incomplète (si le produit reste bas, l'alerte
//     « À commander » revient normalement).
//   - Demandes hors stock : cochées « reçu » -> traitées ; non cochées -> de nouveau à traiter.
//   - Tant que la commande est en cours, ses produits et demandes ne réalertent pas.
//
// Collections : stock-commandes, stock-produits, stock-mouvements (type "reception"),
// stock-demandes (statut "commande" pendant la commande). Configuration :
// config/stock.receptionFormDocId = document kizeo-forms du formulaire de réception
// (mapping refInterne + signature). refInterne envoyé = "stock-reception::{id}".

const PREFIXE = "stock-reception::";
const ESTHORS = /hors|besoin|demande/i;
const RE_PROD = /produit|designation/i, RE_UNITE = /unit/i, RE_CMD = /command/i, RE_RECU = /recu|livr/i;
const RE_ART = /article|produit|designation|libelle/i, RE_QTE = /quant|qte|nombre|nb/i;

const norm = s => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
function pluriel(mot, n) {
  const m = String(mot || "").trim();
  if (!m || n < 2 || /\s/.test(m) || /[sxz]$/i.test(m)) return m;
  if (/(eau|au|eu)$/i.test(m)) return m + "x";
  return m + "s";
}
// Même règle que la page (réception manuelle) : commande par carton/pack -> parCommande unités comptées.
const parUnite = p => Number(p.parCommande) > 1 && !/unit/i.test(p.uniteCommande || "");
const uniteCmd = p => parUnite(p) ? (p.uniteCommande || "") : (p.uniteComptee || "");
const coche = v => /^(1|true|oui|yes|x|ok|recu|reçu|on)$/i.test(String(v ?? "").trim());

function creer({ kizeoRequest, definitionFormulaire }) {

  async function technicien(db, id) {
    const s = await db.collection("techniciens").doc(String(id || "")).get();
    if (!s.exists) throw { code: 400, msg: "Technicien introuvable" };
    const t = s.data();
    if (!t.kizeoUserId) throw { code: 400, msg: "Ce technicien n'a pas de compte Kizeo" };
    return { technicienId: s.id, technicienNom: t.nomComplet || `${t.prenom || ""} ${t.nom || ""}`.trim(), kizeoUserId: String(t.kizeoUserId) };
  }

  // ── Actions de la page Stock ──
  async function action(db, token, body, par) {
    const { op, id } = body || {};
    const now = new Date().toISOString();

    if (op === "commander") {
      const tech = await technicien(db, body.technicienId);
      const demandees = Array.isArray(body.lignes) ? body.lignes : [];
      const lignes = [];
      for (const l of demandees) {
        const n = Number(l.n);
        if (!Number.isInteger(n) || n <= 0) continue;
        const s = await db.collection("stock-produits").doc(String(l.produitId)).get();
        if (!s.exists) throw { code: 400, msg: "Produit introuvable" };
        const p = s.data();
        lignes.push({ produitId: s.id, nom: p.nom, n, unite: uniteCmd(p), parCommande: parUnite(p) ? Number(p.parCommande) : 1, uniteComptee: p.uniteComptee || "" });
      }
      const demandes = [];
      for (const did of (Array.isArray(body.demandes) ? body.demandes : [])) {
        const s = await db.collection("stock-demandes").doc(String(did)).get();
        if (!s.exists || s.data().statut !== "a-traiter") continue;
        demandes.push({ id: s.id, article: s.data().article || "", quantite: s.data().quantite || "" });
      }
      if (!lignes.length && !demandes.length) throw { code: 400, msg: "Rien à commander : cochez au moins un produit ou une demande" };

      const ref = db.collection("stock-commandes").doc();
      const batch = db.batch();
      batch.set(ref, { ...tech, lignes, demandes, statut: "creee", createdAt: now, creePar: par, updatedAt: now });
      demandes.forEach(d => batch.update(db.collection("stock-demandes").doc(d.id), { statut: "commande", commandeId: ref.id, commandeLe: now }));
      await batch.commit();
      try { return await envoyer(db, token, ref.id); }
      catch (e) { return { id: ref.id, statut: "erreur", erreur: e.msg || e.message }; }
    }

    if (op === "renvoyer") return await envoyer(db, token, String(id));

    if (op === "annuler") {
      const ref = db.collection("stock-commandes").doc(String(id)); const s = await ref.get();
      if (!s.exists) throw { code: 404, msg: "Commande introuvable" };
      const c = s.data();
      if (c.statut === "recu") throw { code: 409, msg: "Cette commande est déjà réceptionnée" };
      const batch = db.batch();
      batch.update(ref, { statut: "annule", annuleLe: now, annulePar: par, updatedAt: now });
      for (const d of (c.demandes || [])) batch.update(db.collection("stock-demandes").doc(d.id), { statut: "a-traiter", commandeId: null });
      await batch.commit();
      return { id, statut: "annule", etaitEnvoye: c.statut === "envoye" };
    }
    throw { code: 400, msg: "Opération inconnue" };
  }

  // ── Envoi du formulaire de réception pré-rempli ──
  async function envoyer(db, token, id) {
    const ref = db.collection("stock-commandes").doc(id);
    const s = await ref.get();
    if (!s.exists) throw { code: 404, msg: "Commande introuvable" };
    const c = s.data();
    if (c.statut !== "creee" && c.statut !== "erreur") throw { code: 409, msg: "Ce formulaire a déjà été envoyé" };
    const echec = async (msg) => { await ref.update({ statut: "erreur", erreur: msg, updatedAt: new Date().toISOString() }); throw { code: 502, msg }; };

    const cfg = (await db.collection("config").doc("stock").get()).data() || {};
    if (!cfg.receptionFormDocId) return echec("Formulaire Kizeo de réception non choisi (page Stock, « Formulaires »)");
    const fsnap = await db.collection("kizeo-forms").doc(cfg.receptionFormDocId).get();
    if (!fsnap.exists) return echec("Formulaire Kizeo de réception introuvable dans la configuration");
    const form = fsnap.data(), mapping = form.mapping || {};
    if (!form.formId || !mapping.refInterne) return echec("Le formulaire de réception doit avoir son champ « référence interne » relié");

    let def;
    try { def = await definitionFormulaire(token, form.formId); } catch (e) { return echec("Définition du formulaire Kizeo indisponible : " + e.message); }
    const champs = (def.form || def).fields || {};
    const tables = Object.keys(champs).filter(k => champs[k] && champs[k].type === "subform");
    const tProd = tables.find(k => !ESTHORS.test(k)), tHors = tables.find(k => ESTHORS.test(k));
    if (!tProd) return echec("Le formulaire de réception n'a pas de tableau des produits");
    const colsDe = k => Object.keys(champs[k].columns || {});
    const pc = colsDe(tProd), trouve = (cols, re, sauf) => cols.find(x => re.test(x) && !(sauf && sauf.test(x)));
    const cProd = trouve(pc, RE_PROD), cUnite = trouve(pc, RE_UNITE), cCmd = trouve(pc, RE_CMD), cRecu = trouve(pc, RE_RECU);
    if (!cProd || !cRecu) return echec("Le tableau des produits doit avoir une colonne « produit » et une colonne « quantité reçue »");
    if ((c.demandes || []).length && !tHors) return echec("Le formulaire de réception n'a pas de tableau « hors stock » pour les demandes incluses");

    const fields = { [mapping.refInterne]: { value: PREFIXE + id } };
    fields[tProd] = { value: (c.lignes || []).map(l => {
      const r = { [cProd]: { value: l.nom } };
      if (cUnite) r[cUnite] = { value: pluriel(l.unite, 2) + (l.parCommande > 1 ? ` (× ${l.parCommande})` : "") };
      if (cCmd) r[cCmd] = { value: String(l.n) };
      r[cRecu] = { value: String(l.n) };   // pré-rempli avec la quantité commandée : on corrige seulement si différent
      return r;
    }) };
    if (tHors && (c.demandes || []).length) {
      const hc = colsDe(tHors);
      const hArt = trouve(hc, RE_ART), hQte = trouve(hc, RE_QTE, RE_RECU), hRecu = trouve(hc, RE_RECU);
      if (!hArt || !hRecu) return echec("Le tableau « hors stock » doit avoir une colonne « article » et une colonne « reçu »");
      fields[tHors] = { value: c.demandes.map(d => {
        const r = { [hArt]: { value: d.article } };
        if (hQte) r[hQte] = { value: d.quantite || "" };
        r[hRecu] = { value: "" };
        return r;
      }) };
    }

    const r = await kizeoRequest(token, "POST", `/forms/${encodeURIComponent(form.formId)}/push`, { recipient_user_id: c.kizeoUserId, fields });
    if (r.status < 200 || r.status >= 300) return echec(`Kizeo a refusé l'envoi (${r.status}) ${(r.body || r.error || "").slice(0, 200)}`);
    let dataId = null;
    try { dataId = String(JSON.parse(r.body).data.data_id); } catch (e) { /* format inattendu */ }
    const now = new Date().toISOString();
    await ref.update({ statut: "envoye", envoyeLe: now, kizeoDataId: dataId, kizeoFormId: String(form.formId), erreur: "", updatedAt: now });
    console.log(`Stock commande ${id}: formulaire de réception envoyé à ${c.technicienNom}, ${(c.lignes || []).length} produit(s), ${(c.demandes || []).length} demande(s)`);
    return { id, statut: "envoye", envoyeLe: now };
  }

  // ── Réception de la fiche Kizeo (appelé par receiveKizeoSubmission, signature déjà contrôlée) ──
  async function recevoir(db, refInterne, fields, technicien, dataId) {
    const id = refInterne.slice(PREFIXE.length);
    const ref = db.collection("stock-commandes").doc(id);
    const s = await ref.get();
    if (!s.exists) { console.warn(`Stock commande ${id} inconnue, fiche ${dataId} ignorée`); return true; }
    const c = s.data();
    if (c.statut === "recu") return true;
    if (c.statut === "annule") { console.warn(`Stock commande ${id} annulée, fiche ${dataId} ignorée`); return true; }

    const val = (row, re, sauf) => { const k = Object.keys(row || {}).find(x => re.test(x) && !(sauf && sauf.test(x))); const v = k ? row[k] : null; return v && typeof v === "object" ? v.value : v; };
    const tables = Object.keys(fields).filter(k => Array.isArray(fields[k] && fields[k].value));
    const tProd = tables.find(k => !ESTHORS.test(k)), tHors = tables.find(k => ESTHORS.test(k));
    const lignes = c.lignes || [];
    const parNom = new Map(lignes.map(l => [norm(l.nom), l]));
    const produitsSnap = await db.collection("stock-produits").get();
    const produits = new Map(produitsSnap.docs.map(d => [d.id, { id: d.id, ...d.data() }]));
    const now = new Date().toISOString(), qui = technicien || c.technicienNom || "";
    const batch = db.batch();
    const resultat = { produits: [], demandes: [] };

    (tProd ? fields[tProd].value : []).forEach((row, i) => {
      const l = parNom.get(norm(val(row, RE_PROD))) || lignes[i];
      const p = l && produits.get(l.produitId);
      if (!p) return;
      const txt = String(val(row, RE_RECU) ?? "").trim().replace(",", ".");
      const recu = txt === "" ? 0 : Number(txt);
      if (!Number.isFinite(recu) || recu < 0) { resultat.produits.push({ produitId: p.id, nom: p.nom, commande: l.n, recu: null, saisie: txt }); return; }
      resultat.produits.push({ produitId: p.id, nom: p.nom, commande: l.n, recu });
      if (recu === 0) return;
      const avant = p.stock ?? null, apres = (Number(avant) || 0) + recu * (l.parCommande || 1);
      p.stock = apres;  // si le même produit apparaît deux fois
      batch.update(db.collection("stock-produits").doc(p.id), { stock: apres, stockMaj: now, stockSource: "reception", updatedAt: now });
      batch.set(db.collection("stock-mouvements").doc(), {
        produitId: p.id, produitNom: p.nom, type: "reception", avant, apres, unite: p.uniteComptee || "",
        recu, recuUnite: l.unite, note: recu < l.n ? `${l.n} commandé${l.n > 1 ? "s" : ""}, livraison incomplète` : "",
        par: qui, at: now, commandeId: id, kizeoDataId: String(dataId),
      });
    });

    const rowsHors = tHors ? fields[tHors].value : [];
    const parArt = new Map(rowsHors.map(r => [norm(val(r, RE_ART)), r]));
    (c.demandes || []).forEach((d, i) => {
      const row = parArt.get(norm(d.article)) || rowsHors[i];
      const ok = row ? coche(val(row, RE_RECU)) : false;
      resultat.demandes.push({ id: d.id, article: d.article, recu: ok });
      batch.update(db.collection("stock-demandes").doc(d.id), ok
        ? { statut: "traite", traiteLe: now, traitePar: "Réception Kizeo : " + qui }
        : { statut: "a-traiter", commandeId: null });
    });

    batch.update(ref, { statut: "recu", recuLe: now, technicienReponse: technicien || "", kizeoDataId: String(dataId), resultat, updatedAt: now });
    await batch.commit();
    console.log(`Stock commande ${id}: réceptionnée par ${qui}, ${resultat.produits.length} produit(s), ${resultat.demandes.filter(d => d.recu).length}/${resultat.demandes.length} demande(s) reçue(s)`);
    return true;
  }

  return { PREFIXE, action, envoyer, recevoir };
}

module.exports = { creer };
