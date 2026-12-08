#!/usr/bin/env node
// Alerte mail quotidienne pour le suivi fournisseurs (Fournisseurs.html).
// Reprend la même logique métier que la page « À surveiller » pour les
// trois catégories choisies : retard, échéances sous 30 jours, et le
// circuit de traitement des tarifs (préparer / tiers / saisie / diffusion).
// Zéro dépendance npm : fetch natif de Node 18+ pour Supabase et Resend.

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const DEST_EMAIL = process.env.ALERTES_DEST_EMAIL;
const FROM_EMAIL = process.env.ALERTES_FROM_EMAIL || 'Suivi fournisseurs <onboarding@resend.dev>';

for (const [nom, val] of Object.entries({ SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY, DEST_EMAIL })) {
  if (!val) { console.error(`Variable manquante : ${nom}`); process.exit(1); }
}

const attendre = (ms) => new Promise((r) => setTimeout(r, ms));

// Supabase renvoie parfois une erreur passagère ("JWT issued at future") sur
// la traduction des nouvelles clés secret côté serveur : on retente quelques
// fois avant d'abandonner, pour que l'envoi quotidien ne tombe pas en panne
// pour un simple aléa.
async function fetchAvecRetry(url, options, tentatives = 3) {
  for (let i = 1; i <= tentatives; i++) {
    const r = await fetch(url, options);
    if (r.ok || i === tentatives) return r;
    await attendre(1500 * i);
  }
}

// Supabase plafonne une lecture à 1000 lignes : on pagine pour tout récupérer
// (même logique que la fonction tout() de Fournisseurs.html).
async function supabase(table, params = '') {
  const PAGE = 1000;
  let lignes = [], depart = 0;
  for (;;) {
    // Les nouvelles clés "secret" (sb_secret_...) ne sont pas des JWT : elles
    // sont rejetées dans l'en-tête Authorization et doivent passer uniquement
    // par apikey (contrairement à l'ancienne clé service_role).
    const r = await fetchAvecRetry(`${SUPABASE_URL}/rest/v1/${table}?select=*${params}`, {
      headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Range: `${depart}-${depart + PAGE - 1}` },
    });
    if (!r.ok) throw new Error(`Lecture ${table} impossible : ${r.status} ${await r.text()}`);
    const page = await r.json();
    lignes = lignes.concat(page);
    if (page.length < PAGE) return lignes;
    depart += PAGE;
  }
}

const AUJ = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };
const jour = (s) => { if (!s) return null; const d = new Date(s + 'T00:00:00'); return isNaN(d) ? null : d; };
const ecart = (d) => Math.round((d - AUJ()) / 86400000);
const fr = (s) => { const d = jour(s); return d ? d.toLocaleDateString('fr-FR') : '-'; };
const moisPlus = (d, n) => { const r = new Date(d); const j = r.getDate(); r.setMonth(r.getMonth() + Number(n)); if (r.getDate() < j) r.setDate(0); return r; };
const lundiSuivant = (d) => { const r = new Date(d); r.setDate(r.getDate() + (((8 - r.getDay()) % 7) || 7)); return r; };

// ---- Versions tarifaires d'un fournisseur (portage fidèle de versions() dans Fournisseurs.html) ----
function versions(tarifsFrs) {
  const v = tarifsFrs.slice().sort((a, b) => a.date_application.localeCompare(b.date_application)
    || (a.created_at || '').localeCompare(b.created_at || ''));
  const structurantes = v.filter((t) => t.etat !== 'PAS DE MODIF');
  const calc = {};
  structurantes.forEach((t, i) => {
    const debut = jour(t.date_application);
    const apres = structurantes.slice(i + 1);
    const remplacee = apres.some((x) => x.date_application === t.date_application);
    const suivante = apres.find((x) => x.date_application > t.date_application);
    const fin = suivante ? new Date(jour(suivante.date_application).getTime() - 86400000) : null;
    let statut = 'Périmé';
    if (remplacee) statut = 'Remplacé';
    else if (debut > AUJ()) statut = 'À venir';
    else if (!fin || fin >= AUJ()) statut = 'En vigueur';
    calc[t.id] = { debut, fin, statut, remplacee };
  });
  return v.map((t) => (t.etat === 'PAS DE MODIF'
    ? { ...t, debut: jour(t.date_application), fin: null, statut: 'Inchangé', remplacee: false }
    : { ...t, ...calc[t.id] }));
}

// ---- Niveau retard / surveiller d'un fournisseur (sous-ensemble fidèle de situation()) ----
function situation(f, tarifsFrs) {
  if (f.mode_suivi === 'Sans surveillance' || f.statut === 'Clos') return null;
  const v = versions(tarifsFrs);
  const enCours = [...v].reverse().find((x) => x.statut !== 'Inchangé' && x.debut <= AUJ() && !x.remplacee) || null;
  const verifie = jour(f.verifie_le);

  let echeance = null;
  if (f.mode_suivi === 'Échéance prévisible') {
    echeance = jour(f.prochaine_revision);
  } else {
    const repere = [enCours ? enCours.debut : null, verifie].filter(Boolean).sort((a, b) => b - a)[0];
    const prevue = jour(f.prochaine_revision);
    if (prevue && (!repere || prevue > repere)) echeance = prevue;
    else if (repere && f.periodicite_mois) echeance = moisPlus(repere, f.periodicite_mois);
  }
  if (!echeance) return null;
  const jours = ecart(echeance);
  if (!enCours && !verifie) return { f, niveau: 'retard', detail: 'Aucun tarif enregistré', echeance };
  if (jours < 0) return { f, niveau: 'retard', detail: `Attendu depuis ${Math.abs(jours)} j`, echeance };
  if (jours <= 30) return { f, niveau: 'surveiller', detail: `Échéance dans ${jours} j`, echeance };
  return null;
}

// ---- Circuit de traitement des tarifs (portage fidèle de baseCircuit()) ----
const HORS_CIRCUIT = ['NE PAS SAISIR', 'PAS DE MODIF', 'NON TRAITE'];
const ETAT_TIERS = ['EN ATT MARION', 'ATT FRS TARIFS', 'ATT BAN'];

function idsRemplaces(tarifsParFournisseur) {
  const ids = new Set();
  for (const lot of Object.values(tarifsParFournisseur)) {
    const retenu = {};
    for (const t of lot) {
      const k = t.date_application;
      if (!retenu[k]) { retenu[k] = t; continue; }
      const recent = (t.created_at || '') > (retenu[k].created_at || '') ? t : retenu[k];
      ids.add((recent === t ? retenu[k] : t).id);
      retenu[k] = recent;
    }
  }
  return ids;
}

function circuitTarifs(tarifs, noms) {
  const limite = new Date(AUJ().getTime() + 15 * 86400000);
  const tarifsParFournisseur = {};
  tarifs.forEach((t) => (tarifsParFournisseur[t.fournisseur_id] ??= []).push(t));
  const remplaces = idsRemplaces(tarifsParFournisseur);
  const liste = tarifs
    .filter((t) => {
      const d0 = jour(t.date_application);
      if (!d0 || d0 > limite) return false;
      if (remplaces.has(t.id)) return false;
      if (t.diffusion) return false;
      if (HORS_CIRCUIT.includes(t.etat)) return false;
      return true;
    })
    .map((t) => ({ ...t, debut: jour(t.date_application), frs: noms[t.fournisseur_id] }))
    .filter((t) => t.frs)
    .sort((a, b) => a.debut - b.debut);

  return {
    preparer: liste.filter((t) => !t.maj_sap && (!t.etat || t.etat === 'A FAIRE')),
    tiers: liste.filter((t) => !t.maj_sap && ETAT_TIERS.includes(t.etat)),
    saisie: liste.filter((t) => !t.maj_sap && t.etat === 'A SAISIR'),
    diffusion: liste.filter((t) => !!t.maj_sap),
  };
}

async function main() {
  const [fournisseurs, tarifs] = await Promise.all([
    supabase('fournisseurs'),
    supabase('tarifs', '&order=date_application.asc'),
  ]);
  console.log(`Diagnostic : ${fournisseurs.length} fournisseurs, ${tarifs.length} tarifs reçus de Supabase.`);
  const noms = Object.fromEntries(fournisseurs.map((f) => [f.id, f]));
  const tarifsParFournisseur = {};
  tarifs.forEach((t) => (tarifsParFournisseur[t.fournisseur_id] ??= []).push(t));

  const situations = fournisseurs
    .map((f) => situation(f, tarifsParFournisseur[f.id] || []))
    .filter(Boolean);
  const retard = situations.filter((s) => s.niveau === 'retard').sort((a, b) => a.echeance - b.echeance);
  const surveiller = situations.filter((s) => s.niveau === 'surveiller').sort((a, b) => a.echeance - b.echeance);
  const circuit = circuitTarifs(tarifs, noms);

  // Un <div> par fournisseur (plutôt qu'une <li>) : certains clients mail
  // écrasent le style des listes et collent les lignes entre elles.
  const section = (titre, items, fait) => `
    <h3 style="font-family:Georgia,serif;color:#015959;margin:20px 0 6px">${titre} (${items.length})</h3>
    ${items.length
      ? items.map((x) => `<div style="margin:3px 0">${fait(x)}</div>`).join('')
      : '<div style="color:#5C6F6C">Rien à signaler.</div>'}`;

  const html = `<div style="font-family:Calibri,Arial,sans-serif;color:#16302E;max-width:640px">
    <h2 style="font-family:Georgia,serif;color:#015959;margin-bottom:2px">Suivi fournisseurs — récapitulatif du ${AUJ().toLocaleDateString('fr-FR')}</h2>
    <p style="color:#5C6F6C;margin-top:4px">Les trois catégories suivies par alerte mail.</p>
    ${section('🔴 Retard', retard, (s) => `<b>${s.f.raison_sociale}</b> — ${s.detail}`)}
    ${section('🟠 Échéances sous 30 jours', surveiller, (s) => `<b>${s.f.raison_sociale}</b> — dans ${ecart(s.echeance)} j`)}
    ${section('🗂️ Tarifs à préparer', circuit.preparer, (t) => `<b>${t.frs.raison_sociale}</b> — le ${fr(t.date_application)}`)}
    ${section('⏳ En attente d’un tiers', circuit.tiers, (t) => `<b>${t.frs.raison_sociale}</b>`)}
    ${section('✏️ À saisir dans SAP', circuit.saisie, (t) => `<b>${t.frs.raison_sociale}</b> — le ${fr(t.date_application)}`)}
    ${section('📣 Pas encore diffusés', circuit.diffusion, (t) => `<b>${t.frs.raison_sociale}</b> — diffusion le ${lundiSuivant(jour(t.maj_sap)).toLocaleDateString('fr-FR')}`)}
    <p style="color:#5C6F6C;font-size:13px;margin-top:26px">Généré automatiquement chaque matin. Catégories et fréquence réglables à la demande.</p>
  </div>`;

  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: FROM_EMAIL,
      to: [DEST_EMAIL],
      subject: `Suivi fournisseurs — ${retard.length} en retard, ${surveiller.length} à surveiller, ${circuit.preparer.length + circuit.tiers.length + circuit.saisie.length + circuit.diffusion.length} tarifs en circuit`,
      html,
    }),
  });
  if (!r.ok) throw new Error(`Envoi Resend impossible : ${r.status} ${await r.text()}`);
  console.log('Email envoyé avec succès.');
}

main().catch((e) => { console.error(e); process.exit(1); });
