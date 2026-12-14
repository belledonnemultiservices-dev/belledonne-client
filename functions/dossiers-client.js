// Dossiers par bon de commande pour l'espace client (vue « Mes interventions »).
// Lecture seule : rassemble suivi + rapports reçus + rapports publiés + absents
// d'UN client et ne renvoie que des informations présentables au client.
// Jamais : nom des techniciens, coordonnées des locataires, notes internes, Kizeo.

// Clients pour lesquels la nouvelle vue est activée (pilote).
const PILOTES = ["Grenoble Habitat"];
// Bons visibles : ceux reçus à partir de cette date, plus quelques exemples choisis.
const DEPUIS = { "Grenoble Habitat": "2027-01-01" };
const EXEMPLES = { "Grenoble Habitat": ["26100362", "26110430"] };
function visible(client, bc, recuLe) {
  if ((EXEMPLES[client] || []).includes(String(bc))) return true;
  const d = DEPUIS[client];
  return !d || String(recuLe || "") >= d;
}


// "2026-12-02T11:00" (heure locale saisie) -> "02/12/2026 à 11h00"
function dateHeure(s) {
  if (!s) return "";
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/);
  if (!m) return String(s);
  return `${m[3]}/${m[2]}/${m[1]}` + (m[4] ? ` à ${m[4]}h${m[5]}` : "");
}

function statutClient(s) {
  const t = String(s || "").toLowerCase();
  if (t.includes("annul")) return "Annulé";
  if (t.includes("termin") || t.includes("clôtur") || t.includes("factur")) return "Terminé";
  if (t.includes("valid") || t.includes("traiter") || t.includes("attente")) return "Reçu";
  return "En cours";
}

// Statut vu par le client (différent du statut interne, qui sert à la facturation) :
// En cours tant qu'un passage reste à faire, Terminé quand tous les passages sont faits.
function statutVuClient(statutInterne, passages) {
  if (statutClient(statutInterne) === "Annulé") return "Annulé";
  if (!passages.length) return statutClient(statutInterne) === "Terminé" ? "Terminé" : "Reçu";
  return passages.every(estFait) ? "Terminé" : "En cours";
}
const estFait = p => p.etat.startsWith("Réalisé") || p.etat === "Locataire absent" || p.etat === "Non réalisé";
// Prochain passage à venir, dernier passage réalisé, et date de tri.
function datesRepere(passages, recu) {
  const avenir = passages.filter(p => p.etat === "Prévu" && p.debut).map(p => p.debut).sort();
  const faits = passages.filter(p => estFait(p) && p.debut).map(p => p.debut).sort();
  return { prochain: avenir[0] || "", dernier: faits[faits.length - 1] || "", maj: avenir[0] || faits[faits.length - 1] || recu || "" };
}

function numDepuisLibelle(label) {
  const m = String(label || "").match(/(\d+)\s*(?:er|e|ème|eme|nd)?\s*passage/i);
  return m ? m[1] : null;
}


async function construire(db, client) {
  const [suiviSnap, recepSnap, rapSnap, absSnap] = await Promise.all([
    db.collection("suivi").where("client", "==", client).get(),
    db.collection("reception-rapports").where("client", "==", client).get(),
    db.collection("rapports").where("client", "==", client).get(),
    db.collection("absents").where("client", "==", client).get(),
  ]);
  const receptions = recepSnap.docs.map(d => ({ id: d.id, ...d.data() }));
  const publies = rapSnap.docs.map(d => ({ id: d.id, ...d.data() }));
  const absents = absSnap.docs.map(d => d.data());
  const recepParUrl = new Map(receptions.filter(r => r.fileUrl).map(r => [r.fileUrl, r]));
  const publieUtilise = new Set();

  const dossiers = [];
  for (const sd of suiviSnap.docs) {
    const s = sd.data();
    const bc = String(s.bc || "").trim();
    if (!bc || String(s.nature || "").toLowerCase() === "devis") continue;

    const passagesSrc = (Array.isArray(s.passages) ? s.passages : []).filter(p => p && typeof p === "object");
    const recDossier = receptions.filter(r => r.suiviId === sd.id);
    const notifsBailleur = passagesSrc.map(p => p.notifs && p.notifs.bailleur && p.notifs.bailleur.le).filter(Boolean).sort();
    const seuilNotif = notifsBailleur[0] || (Array.isArray(s.notifBailleur) ? [...s.notifBailleur].sort()[0] : null) || null;
    const maintenant = new Date().toISOString().slice(0, 16);

    // ── Passages et rapports liés ──
    const passages = passagesSrc
      .sort((a, b) => String(a.debut || "").localeCompare(String(b.debut || "")))
      .map(p => {
        // « en-attente » = formulaire envoyé au technicien, pas encore rempli : ce n'est pas un rapport.
        const recs = recDossier.filter(r => r.passageId && r.passageId === p.passageId && r.statut !== "en-attente");
        const rapports = [];
        for (const r of recs) {
          const pub = publies.find(x => x.pdfUrl && x.pdfUrl === r.fileUrl);
          if (pub) { publieUtilise.add(pub.id); rapports.push({ titre: r.passageLabel || pub.passage || "Rapport", date: pub.date || "", url: pub.pdfUrl }); }
        }
        // Fait = le technicien a rendu son rapport (même s'il n'est pas encore envoyé au client).
        const absence = recs.find(r => r.absence);
        const envoye = recs.some(r => r.statut === "envoye" && !r.absence);
        const recu = recs.some(r => !r.absence);
        let etat = "Prévu";
        if (absence) etat = absence.absence.statut === "absent" ? "Locataire absent" : "Non réalisé";
        else if (envoye) etat = "Réalisé";
        else if (recu) etat = "Réalisé, rapport en préparation";
        else if (p.debut && p.debut < maintenant) etat = "En attente du compte rendu";
        return {
          num: String(p.num || ""),
          libelle: p.libelle || (String(p.num) === "0" ? "Pose d'affiches" : `Passage ${p.num || ""}`),
          debut: p.debut || "", fin: p.fin || "",
          quand: dateHeure(p.debut) + (p.fin && String(p.fin).slice(0, 10) === String(p.debut).slice(0, 10) ? ` – ${String(p.fin).slice(11, 13)}h${String(p.fin).slice(14, 16)}` : ""),
          etat, rapports,
        };
      });

    // Rapport consolidé : document du dossier entier, il couvre tous les passages passés
    const consolides = [];
    for (const p of passages) {
      p.rapports = p.rapports.filter(r => { if (/consolid/i.test(r.titre)) { consolides.push(r); return false; } return true; });
    }
    const affichesPosees = (Array.isArray(s.journal) ? s.journal : []).some(j => /^Affiches posées/.test(String(j.texte || "")));
    for (const p of passages) {
      if (consolides.length && p.debut && p.debut < maintenant && (p.etat === "En attente du compte rendu" || p.etat.startsWith("Réalisé"))) p.etat = "Réalisé";
      if (String(p.num) === "0" && affichesPosees) p.etat = "Réalisé";
    }

    // Rapports publiés de ce BC non rattachés à un passage (anciens rapports, consolidés…)
    const autres = publies
      .filter(x => !publieUtilise.has(x.id) && String(x.bc || "").trim() === bc)
      .filter(x => { const r = recepParUrl.get(x.pdfUrl); return !r || !r.suiviId || r.suiviId === sd.id; })
      .map(x => {
        const r = recepParUrl.get(x.pdfUrl);
        const cible = passages.find(p => p.num && p.num === numDepuisLibelle(x.passage));
        const item = { titre: x.passage || "Rapport", date: x.date || "", url: x.pdfUrl };
        if (cible && !/consolid/i.test(x.passage || "")) { cible.rapports.push(item); if (cible.etat.startsWith("Réalisé")) cible.etat = "Réalisé"; return null; }
        return item;
      }).filter(Boolean);
    autres.forEach(a => publies.forEach(x => { if (x.pdfUrl === a.url) publieUtilise.add(x.id); }));

    // Date de réception du bon (repli pour le tri quand aucun passage n'est planifié)
    const recu = s.createdAt || (s.dateEmission ? s.dateEmission + "T08:00:00.000Z" : "");

    if (!visible(client, bc, recu)) continue;
    dossiers.push({
      id: sd.id, bc,
      site: s.adresse || "", logement: (s.lot && s.lot.logement) || "",
      nature: s.nature || "", statut: statutVuClient(s.statut, passages),
      recuLe: recu, majLe: datesRepere(passages, recu).maj,
      prochain: datesRepere(passages, recu).prochain, dernier: datesRepere(passages, recu).dernier,
      passages, autresRapports: [...consolides, ...autres],
    });
  }

  // Rapports publiés sans aucun dossier (historique ancien) : groupés par BC
  const orphelins = new Map();
  for (const x of publies) {
    if (publieUtilise.has(x.id)) continue;
    const bc = String(x.bc || "").trim() || "Sans numéro";
    if (!orphelins.has(bc)) orphelins.set(bc, []);
    orphelins.get(bc).push(x);
  }
  for (const [bc, xs] of orphelins) {
    if (!visible(client, bc, xs[0].date)) continue;
    xs.sort((a, b) => String(a.date).localeCompare(String(b.date)));
    dossiers.push({
      id: "ancien-" + bc, bc, site: xs[0].site || "", logement: "", nature: xs[0].nuisible || "",
      statut: "Terminé", recuLe: xs[0].date, majLe: xs[xs.length - 1].date, prochain: "", dernier: xs[xs.length - 1].date, passages: [],
      autresRapports: xs.map(x => ({ titre: x.passage || "Rapport", date: x.date || "", url: x.pdfUrl })),
    });
  }

  dossiers.sort((a, b) => String(b.majLe).localeCompare(String(a.majLe)));
  return dossiers;
}

module.exports = { PILOTES, construire };
