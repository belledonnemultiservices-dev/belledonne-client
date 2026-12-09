// ── MODULE STOCK : INVENTAIRES PROGRAMMÉS (08/12/2026) ─────────────────────
// Séparé du Suivi et des Tâches (décision de Yacine) : l'inventaire du local se
// programme depuis la page Stock, avec une date et un technicien.
//   1. Programmation : rendez-vous dans l'agenda Google du technicien.
//   2. Envoi automatique du formulaire Kizeo 24 h avant (tâche planifiée), ou à la
//      main (« Envoyer maintenant »). Le tableau du formulaire est pré-rempli avec
//      les produits suivis (une ligne par produit, avec son unité).
//   3. Réception : la fiche signée remplace le stock de chaque produit compté.
//      Une case vide = produit non compté, son stock n'est pas touché.
//
// Collections : stock-inventaires (un document par inventaire), stock-produits,
// stock-mouvements (type "inventaire"). Configuration : config/stock.inventaireFormDocId
// = identifiant du document kizeo-forms du formulaire d'inventaire (son mapping doit
// contenir refInterne et signature). refInterne envoyé = "stock-inventaire::{id}".

const PREFIXE = "stock-inventaire::";
const ESTBESOIN = /besoin|demande/i;
const AVANCE_ENVOI_MS = 24 * 3600 * 1000;
const DUREE_RDV_MIN = 60;

const norm = s => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// Accord simple des unités (même règle que stock-calcul.js côté page).
function pluriel(mot, n) {
  const m = String(mot || "").trim();
  if (!m || n < 2 || /\s/.test(m) || /[sxz]$/i.test(m)) return m;
  if (/(eau|au|eu)$/i.test(m)) return m + "x";
  return m + "s";
}

// "2026-12-10" + "08:00" en heure de Paris -> instant UTC (gère l'heure d'été).
function instantParis(date, heure) {
  const [h, mi] = String(heure || "08:00").split(":").map(Number);
  const naif = Date.UTC(...date.split("-").map((x, i) => i === 1 ? Number(x) - 1 : Number(x)), h, mi);
  const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  const p = Object.fromEntries(fmt.formatToParts(new Date(naif)).map(x => [x.type, x.value]));
  const vuParis = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute);
  return new Date(naif - (vuParis - naif));
}
const ajouterMinutes = (date, heure, min) => {
  const [h, m] = heure.split(":").map(Number); const t = h * 60 + m + min;
  return `${date}T${String(Math.floor(t / 60) % 24).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}:00`;
};

function creer({ kizeoRequest, definitionFormulaire }) {

  // ── Agenda Google du technicien ──
  async function agenda(gcalJson, inv, operation) {
    if (!inv.technicienEmail) return { eventId: null, info: "pas d'email d'agenda pour ce technicien" };
    const { google } = require("googleapis");
    const auth = new google.auth.GoogleAuth({ credentials: JSON.parse(gcalJson), scopes: ["https://www.googleapis.com/auth/calendar"] });
    const calendar = google.calendar({ version: "v3", auth });
    const absent = e => e && (e.code === 404 || e.code === 410 || e.status === 404 || e.status === 410);
    if (operation === "delete") {
      if (!inv.calEventId) return { eventId: null };
      try { await calendar.events.delete({ calendarId: inv.technicienEmail, eventId: inv.calEventId }); } catch (e) { if (!absent(e)) throw e; }
      return { eventId: null };
    }
    const event = {
      summary: "Inventaire du stock — local",
      description: "Compter les produits du local et remplir le formulaire Kizeo « Inventaire stock ».\nLe formulaire arrive dans Kizeo la veille.",
      start: { dateTime: `${inv.date}T${inv.heure}:00`, timeZone: "Europe/Paris" },
      end: { dateTime: ajouterMinutes(inv.date, inv.heure, DUREE_RDV_MIN), timeZone: "Europe/Paris" },
      colorId: "5",
      reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 60 }] },
    };
    if (inv.calEventId) {
      let r = null;
      try { r = await calendar.events.patch({ calendarId: inv.technicienEmail, eventId: inv.calEventId, resource: event }); } catch (e) { if (!absent(e)) throw e; }
      if (r && r.data && r.data.status !== "cancelled") return { eventId: r.data.id };
    }
    const r = await calendar.events.insert({ calendarId: inv.technicienEmail, resource: event });
    return { eventId: r.data.id };
  }

  async function technicien(db, id) {
    const s = await db.collection("techniciens").doc(String(id)).get();
    if (!s.exists) throw { code: 400, msg: "Technicien introuvable" };
    const t = s.data();
    if (!t.kizeoUserId) throw { code: 400, msg: "Ce technicien n'a pas de compte Kizeo" };
    return { technicienId: s.id, technicienNom: t.nomComplet || `${t.prenom || ""} ${t.nom || ""}`.trim(), kizeoUserId: String(t.kizeoUserId), technicienEmail: t.email || "" };
  }

  // ── Programmer / modifier / annuler (appelé par la page Stock) ──
  async function action(db, gcalJson, token, body, par) {
    const { op, id } = body || {};
    const col = db.collection("stock-inventaires");
    const now = new Date().toISOString();

    if (op === "programmer" || op === "modifier") {
      const { date, heure = "08:00", technicienId } = body;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ""))) throw { code: 400, msg: "Date invalide" };
      if (!/^\d{2}:\d{2}$/.test(String(heure))) throw { code: 400, msg: "Heure invalide" };
      const debut = instantParis(date, heure);
      if (debut.getTime() < Date.now()) throw { code: 400, msg: "La date est déjà passée" };
      const tech = await technicien(db, technicienId);
      let ref = op === "modifier" ? col.doc(String(id)) : col.doc();
      let ancien = null;
      if (op === "modifier") {
        const s = await ref.get();
        if (!s.exists) throw { code: 404, msg: "Inventaire introuvable" };
        ancien = s.data();
        if (ancien.statut !== "programme") throw { code: 409, msg: "Cet inventaire est déjà parti : annulez-le et programmez-en un autre" };
      }
      const inv = { ...(ancien || {}), ...tech, date, heure, debutLe: debut.toISOString(), envoiPrevuLe: new Date(debut.getTime() - AVANCE_ENVOI_MS).toISOString() };
      // Changement de technicien : l'ancien rendez-vous part de son agenda
      if (ancien && ancien.calEventId && ancien.technicienEmail !== inv.technicienEmail) {
        try { await agenda(gcalJson, ancien, "delete"); } catch (e) { console.error("Stock inventaire: suppression ancien rdv:", e.message); }
        inv.calEventId = null;
      }
      let agendaErreur = "";
      try { inv.calEventId = (await agenda(gcalJson, inv, "upsert")).eventId; } catch (e) { agendaErreur = e.message; console.error("Stock inventaire: agenda:", e.message); }
      const doc = { ...inv, statut: "programme", agendaErreur, updatedAt: now, ...(ancien ? {} : { createdAt: now, creePar: par }) };
      await ref.set(doc);
      return { id: ref.id, ...doc };
    }

    if (op === "annuler") {
      const ref = col.doc(String(id)); const s = await ref.get();
      if (!s.exists) throw { code: 404, msg: "Inventaire introuvable" };
      const inv = s.data();
      if (inv.statut === "recu") throw { code: 409, msg: "Cet inventaire est déjà rentré" };
      try { await agenda(gcalJson, inv, "delete"); } catch (e) { console.error("Stock inventaire: agenda:", e.message); }
      await ref.update({ statut: "annule", calEventId: null, annuleLe: now, annulePar: par, updatedAt: now });
      return { id, statut: "annule", etaitEnvoye: inv.statut === "envoye" };
    }

    if (op === "envoyer") return await envoyer(db, token, String(id), "manuel");
    throw { code: 400, msg: "Opération inconnue" };
  }

  // ── Envoi du formulaire Kizeo pré-rempli ──
  async function envoyer(db, token, id, origine) {
    const ref = db.collection("stock-inventaires").doc(id);
    const s = await ref.get();
    if (!s.exists) throw { code: 404, msg: "Inventaire introuvable" };
    const inv = s.data();
    if (inv.statut !== "programme" && inv.statut !== "erreur") throw { code: 409, msg: "Cet inventaire a déjà été envoyé" };

    const echec = async (msg) => { await ref.update({ statut: "erreur", erreur: msg, updatedAt: new Date().toISOString() }); throw { code: 502, msg }; };

    const cfg = (await db.collection("config").doc("stock").get()).data() || {};
    if (!cfg.inventaireFormDocId) return echec("Formulaire Kizeo d'inventaire non choisi (page Stock, réglages)");
    const fs = await db.collection("kizeo-forms").doc(cfg.inventaireFormDocId).get();
    if (!fs.exists) return echec("Formulaire Kizeo d'inventaire introuvable dans la configuration");
    const form = fs.data(), mapping = form.mapping || {};
    if (!form.formId || !mapping.refInterne) return echec("Le formulaire d'inventaire doit avoir son champ « référence interne » relié (page Formulaires Kizeo)");

    let def;
    try { def = await definitionFormulaire(token, form.formId); } catch (e) { return echec("Définition du formulaire Kizeo indisponible : " + e.message); }
    const champs = (def.form || def).fields || {};
    // Deux tableaux possibles : celui des produits (pré-rempli) et « Besoins hors stock » (laissé vide)
    const cleTab = Object.keys(champs).find(k => champs[k] && champs[k].type === "subform" && !ESTBESOIN.test(k));
    if (!cleTab) return echec("Le formulaire d'inventaire n'a pas de tableau des produits");
    const cols = Object.keys(champs[cleTab].columns || {});
    const col = re => cols.find(c => re.test(c));
    const cProd = col(/produit|article|designation/i), cUnite = col(/unit/i), cQte = col(/quant|qte|compt|stock/i);
    if (!cProd || !cQte) return echec("Le tableau doit avoir une colonne « produit » et une colonne « quantité »");

    const ps = await db.collection("stock-produits").get();
    const produits = ps.docs.map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (a.ordre ?? 999) - (b.ordre ?? 999) || String(a.nom).localeCompare(String(b.nom), "fr"));
    if (!produits.length) return echec("Aucun produit à inventorier");
    const lignes = produits.map(p => ({ produitId: p.id, nom: p.nom, unite: p.uniteComptee || "", stockAvant: p.stock ?? null }));

    const fields = { [mapping.refInterne]: { value: PREFIXE + id } };
    fields[cleTab] = { value: lignes.map(l => {
      const ligne = { [cProd]: { value: l.nom } };
      if (cUnite) ligne[cUnite] = { value: pluriel(l.unite, 2) };
      ligne[cQte] = { value: "" };
      return ligne;
    }) };

    const r = await kizeoRequest(token, "POST", `/forms/${encodeURIComponent(form.formId)}/push`, { recipient_user_id: inv.kizeoUserId, fields });
    if (r.status < 200 || r.status >= 300) return echec(`Kizeo a refusé l'envoi (${r.status}) ${(r.body || r.error || "").slice(0, 200)}`);
    let dataId = null;
    try { dataId = String(JSON.parse(r.body).data.data_id); } catch (e) { /* format inattendu */ }
    const now = new Date().toISOString();
    await ref.update({ statut: "envoye", envoyeLe: now, envoiOrigine: origine, kizeoDataId: dataId, kizeoFormId: String(form.formId), lignes, erreur: "", updatedAt: now });
    console.log(`Stock inventaire ${id}: formulaire envoyé à ${inv.technicienNom} (${origine}), ${lignes.length} produits`);
    return { id, statut: "envoye", envoyeLe: now, produits: lignes.length };
  }

  // ── Tâche planifiée : envoie les inventaires dont l'heure d'envoi est passée ──
  async function envoyerDus(db, token) {
    const now = new Date().toISOString();
    const s = await db.collection("stock-inventaires").where("statut", "==", "programme").get();
    for (const d of s.docs) {
      if ((d.data().envoiPrevuLe || "") > now) continue;
      try { await envoyer(db, token, d.id, "auto"); } catch (e) { console.error(`Stock inventaire ${d.id}: envoi auto échoué:`, e.msg || e.message); }
    }
  }

  // ── Réception de la fiche Kizeo (appelé par receiveKizeoSubmission) ──
  // Renvoie false pour laisser la fiche "non lue" et réessayer plus tard.
  async function recevoir(db, refInterne, fields, technicien, dataId) {
    const id = refInterne.slice(PREFIXE.length);
    const ref = db.collection("stock-inventaires").doc(id);
    const s = await ref.get();
    if (!s.exists) { console.warn(`Stock inventaire ${id} inconnu, fiche ${dataId} ignorée`); return true; }
    const inv = s.data();
    if (inv.statut === "recu") return true;           // déjà traité (webhook + pull)
    if (inv.statut === "annule") { console.warn(`Stock inventaire ${id} annulé, fiche ${dataId} ignorée`); return true; }

    const cleTab = Object.keys(fields).find(k => Array.isArray(fields[k] && fields[k].value) && !ESTBESOIN.test(k));
    const rows = cleTab ? fields[cleTab].value : [];
    const val = (row, re) => { const k = Object.keys(row || {}).find(c => re.test(c)); const v = k ? row[k] : null; return v && typeof v === "object" ? v.value : v; };
    const lignes = Array.isArray(inv.lignes) ? inv.lignes : [];
    const parNom = new Map(lignes.map(l => [norm(l.nom), l]));

    const produitsSnap = await db.collection("stock-produits").get();
    const produits = new Map(produitsSnap.docs.map(d => [d.id, { id: d.id, ...d.data() }]));
    const now = new Date().toISOString();
    const batch = db.batch();
    const resultat = { comptes: 0, nonComptes: 0, inconnus: 0, details: [] };

    rows.forEach((row, i) => {
      const nom = String(val(row, /produit|article|designation/i) || "");
      const brut = val(row, /quant|qte|compt|stock/i);
      const ligne = parNom.get(norm(nom)) || lignes[i];
      const p = ligne && produits.get(ligne.produitId);
      if (!p) { resultat.inconnus++; return; }
      const txt = String(brut ?? "").trim().replace(",", ".");
      if (txt === "") { resultat.nonComptes++; resultat.details.push({ produitId: p.id, nom: p.nom, compte: null }); return; }
      const q = Number(txt);
      if (!Number.isFinite(q) || q < 0) { resultat.nonComptes++; resultat.details.push({ produitId: p.id, nom: p.nom, compte: null, saisie: txt }); return; }
      resultat.comptes++;
      resultat.details.push({ produitId: p.id, nom: p.nom, avant: p.stock ?? null, compte: q });
      batch.update(db.collection("stock-produits").doc(p.id), { stock: q, stockMaj: now, stockSource: "inventaire", updatedAt: now });
      batch.set(db.collection("stock-mouvements").doc(), {
        produitId: p.id, produitNom: p.nom, type: "inventaire", avant: p.stock ?? null, apres: q, unite: p.uniteComptee || "",
        note: "", par: technicien || inv.technicienNom || "", at: now, inventaireId: id, kizeoDataId: String(dataId),
      });
    });

    // « Besoins hors stock » : une demande par article (tableau Article / Quantité ; une zone de
    // texte est aussi acceptée, découpée ligne par ligne). Collection stock-demandes.
    const cleBesoins = Object.keys(fields).find(k => k !== cleTab && ESTBESOIN.test(k));
    const vb = cleBesoins ? fields[cleBesoins] : null;
    const brutB = vb && typeof vb === "object" ? vb.value : vb;
    const articles = [];
    if (Array.isArray(brutB)) {
      brutB.forEach(row => {
        const art = String(val(row, /article|produit|designation|besoin|libelle/i) || "").trim();
        const qte = String(val(row, /quant|qte|nombre|nb/i) || "").trim();
        String(art).split(/\n+/).map(x => x.trim()).filter(Boolean).forEach((x, j, tous) => articles.push({ article: x, quantite: tous.length === 1 ? qte : "" }));
      });
    } else if (brutB) {
      String(brutB).split(/\n+/).map(x => x.replace(/^[-•*\s]+/, "").trim()).filter(Boolean).forEach(x => articles.push({ article: x, quantite: "" }));
    }
    articles.forEach((a, i) => batch.set(db.collection("stock-demandes").doc(`${id}-${i + 1}`), {
      article: a.article, quantite: a.quantite, technicien: technicien || inv.technicienNom || "",
      inventaireId: id, kizeoDataId: String(dataId), statut: "a-traiter", at: now,
    }));
    resultat.demandes = articles.length;

    batch.update(ref, { statut: "recu", recuLe: now, technicienReponse: technicien || "", kizeoDataId: String(dataId), resultat, updatedAt: now });
    await batch.commit();
    console.log(`Stock inventaire ${id}: reçu de ${technicien}, ${resultat.comptes} compté(s), ${resultat.nonComptes} non compté(s)`);
    return true;
  }

  return { PREFIXE, action, envoyer, envoyerDus, recevoir, instantParis };
}

module.exports = { creer, instantParis };
