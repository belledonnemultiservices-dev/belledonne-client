// stock-calcul.js — règles du module Stock (décidées le 22/11/2026), partagées par
// stock.html et suivi-badge.js. Toutes les quantités sont dans l'« unité comptée »
// du produit (celle que le technicien compte au local).
//
//   rouge   : stock < minimum
//   orange  : stock <= minimum + 25 % (arrondi au supérieur)
//   ok      : au-dessus
//   inconnu : jamais compté (le premier inventaire fixe le stock de départ)
//
// Quantité proposée (orange et rouge) : ce qui manque pour atteindre le stock cible,
// arrondi à l'unité de commande supérieure (carton, pack…).

export const ETATS = {
  rouge:   { rang: 0, libelle: 'Sous le minimum' },
  orange:  { rang: 1, libelle: 'À commander' },
  inconnu: { rang: 2, libelle: 'Pas encore compté' },
  ok:      { rang: 3, libelle: 'OK' },
};

export function seuilOrange(p) {
  const min = Number(p.minimum) || 0;
  return Math.ceil(Math.round(min * 125) / 100);
}

// Accord simple des unités : « 1 carton », « 2 cartons », « 3 seaux », « pack de 4 » inchangé.
export function pluriel(mot, n) {
  const m = String(mot || '').trim();
  if (!m || n < 2 || /\s/.test(m)) return m;
  if (/[sxz]$/i.test(m)) return m;
  if (/(eau|au|eu)$/i.test(m)) return m + 'x';
  return m + 's';
}

export function libelleQte(n, unite) { return pluriel(unite, n); }

const estALUnite = u => /unit/i.test(String(u || ''));

export function calculer(p) {
  const stock = (p.stock === null || p.stock === undefined || p.stock === '') ? null : Number(p.stock);
  const min = Number(p.minimum) || 0, cible = Number(p.cible) || 0;
  const par = Math.max(1, Number(p.parCommande) || 1);
  let etat = 'ok';
  if (stock === null || !Number.isFinite(stock)) etat = 'inconnu';
  else if (stock < min) etat = 'rouge';
  else if (stock <= seuilOrange(p)) etat = 'orange';

  let commande = null;
  if (etat === 'rouge' || etat === 'orange') {
    const manque = Math.max(0, cible - stock);
    const n = Math.ceil(manque / par);
    const unites = n * par;
    let libelle;
    if (estALUnite(p.uniteCommande) || (par === 1 && p.uniteCommande === p.uniteComptee)) {
      libelle = `${unites} ${pluriel(p.uniteComptee, unites)}`;
    } else {
      libelle = `${n} ${pluriel(p.uniteCommande, n)}` + (par > 1 ? ` (${unites} ${pluriel(p.uniteComptee, unites)})` : '');
    }
    commande = { n, unites, apres: stock + unites, libelle };
  }
  return { etat, stock: etat === 'inconnu' ? null : stock, commande };
}

// Inventaires programmés : alerte quand il en reste SEUIL_INVENTAIRES ou moins à venir
// (programmés ou envoyés, dont la date n'est pas passée), pour en programmer d'autres.
export const SEUIL_INVENTAIRES = 1;
export function inventairesAVenir(inventaires, maintenant = new Date()) {
  const now = maintenant.toISOString();
  return inventaires.filter(i => (i.statut === 'programme' || i.statut === 'envoye') && (i.debutLe || `${i.date}T${i.heure}:00`) > now);
}

// Besoins hors stock (une demande par article, collection stock-demandes) pas encore traités.
export function besoinsATraiter(demandes) {
  return demandes.filter(d => d.statut === 'a-traiter' && String(d.article || '').trim());
}

// Commandes passées (collection stock-commandes) pas encore réceptionnées : leurs produits
// et demandes ne réalertent pas tant que la réception n'est pas rentrée.
export function commandesEnCours(commandes) {
  return commandes.filter(c => ['creee', 'envoye', 'erreur'].includes(c.statut));
}
export function produitsEnCommande(commandes) {
  return new Set(commandesEnCours(commandes).flatMap(c => (c.lignes || []).map(l => l.produitId)));
}
