# SmartJobTracker — génération automatique du CV adapté à l'ajout d'un job (spec pour Claude Code)

Salut Claude. Alex, le 15/12/2026 : « lorsque tu ajoutes un job, fais en sorte que SmartJobTracker génère le CV avec le design minimum ».

## Pourquoi

Le 15/12, Ama a ajouté 5 offres via l'API agent (`add-job`) puis postulé le jour même. Le scoring s'est lancé tout seul à l'import, mais **aucun CV adapté n'a été généré** (`hasTailoredCv: false` sur les 5). Ama a donc postulé avec le CV de base rendu en PDF côté Ama : mise en page cassée (titres collés au paragraphe précédent, soulignés), contenu non adapté aux mots-clés du poste. Résultat : refus en quelques minutes/heures, typiques d'un filtre ATS.

Règle d'Alex désormais : **jamais de candidature avec le CV de base**. Tout job ajouté doit avoir son CV adapté généré par SmartJobTracker, design minimum propre, avant tout envoi.

## État actuel du code (lu le 15/12, HEAD `3c4b72b`)

- `api/_lib/agent.js` (servi en `/api/agent` via rewrite `vercel.json` → `api/deduplicate.js`, plafond Hobby 12 fonctions) : actions lecture `capabilities|jobs|job|profile`, actions apply `claim|result|add-job|request-apply` (`APPLY_ACTIONS` L21).
- `addJob()` insère le job `todo` avec `extras: { addedVia: 'ama', createdAt, location? }`, écrit l'historique, et s'arrête là. Aucun déclenchement scoring ni CV côté serveur — le scoring observé à l'import vient du client quand l'app poll/synchronise.
- `jobDetail()` expose déjà `cvSaved` / `letterSaved` depuis `extras`, et `listItem()` expose `hasTailoredCv: !!cvSavedAt`. `claim()` retourne `jobDetail()` : le contrat de lecture est prêt, il manque la production.
- Génération CV existante : `api/generate-cv.js` (prompt + niveaux ATS light/balanced/max, `MAX_ATTEMPTS = 2`, modèle `CV_MODEL` ou Haiku 4.5, contact autoritaire verbatim, règles candidat) appelée par `src/services/cvGeneration.js` (`generateTailoredCV`, `generateCVForJob({ template = 'minimal' })`, langue auto fr/en/jp, `fetchJobDescription` via `/api/fetch-jd`). Réglages (base CV, template, niveau ATS, règles, contact, outils) lus en **localStorage** côté client : `jobtrackr_cv_base_id`, `jobtrackr_cv_template` (défaut `'minimal'`), profil `jobtrackr_profile`.
- PDF : `src/services/cvPdf.js` rend du HTML via html2pdf.js côté navigateur. Rien côté serveur.

Le trou est donc précis : la génération est 100 % client (localStorage + navigateur ouvert), l'API agent est 100 % serveur. Un job ajouté par Ama quand l'app est fermée n'a ni score serveur ni CV.

## À implémenter

### 1. Action agent `generate-cv` (scope apply) — le minimum viable

Nouvelle action dans `APPLY_ACTIONS`, même handler, pas de nouvelle fonction Vercel.

Requête : `POST /api/agent?action=generate-cv`
```json
{ "jobId": "<uuid>", "idempotencyKey": "<string>", "force": false }
```

Comportement :
1. Charger le job (via `db(userId)`, jamais `rest()` direct — service role, RLS bypassée, cf. en-tête du fichier). 404 si absent.
2. Si `extras.cvSaved.markdown` existe et `force !== true` : retourner l'état `ready` sans régénérer (idempotent, pas de coût IA).
3. Sinon marquer `extras.cvGeneration = { status: 'running', startedAt, requestedBy: 'ama', idempotencyKey }` via `writeJob` (merge extras, `updated_at` now, règles sync de l'en-tête), puis générer :
   - JD : `job.job_description` si présent, sinon fetch de `job.url` avec la même logique que `/api/fetch-jd` (extraire le helper partagé dans `api/_lib/`). JD introuvable → `status: 'failed', reason: 'no_jd'`, réponse 422 `no_job_description`. Ne jamais générer sans JD : c'est exactement le CV générique qu'on veut éliminer.
   - CV de base : table `cvs` (déjà lue par `profile()`), le plus récent ou celui désigné par le profil serveur (voir §3).
   - Appeler la logique de `api/generate-cv.js` **en fonction partagée** (`api/_lib/generateCv.js` extrait du handler), pas en HTTP interne. Mêmes niveaux ATS, même contact autoritaire, mêmes règles anti-fabrication.
   - Écrire `extras.cvSaved = { markdown, filename, template: 'minimal', atsScore, savedAt }` + `extras.cvGeneration = { status: 'ready', finishedAt }` en un seul `writeJob`. `savedAt` obligatoire : `hasTailoredCv` en dépend.
4. Réponse : `{ jobId, cvGeneration: { status: 'ready'|'running'|'failed', reason? }, hasTailoredCv: bool }`. Si la génération dépasse le budget temps de la fonction, répondre `running` et laisser Ama poller `job` (voir §2) ; ne pas bloquer jusqu'au timeout plateforme.
5. Erreurs IA (clé absente, quota, provider) : `status: 'failed', reason: 'ai_error'`, message provider en `detail`, jamais de CV de base substitué en silence.

Garde-fous coût : un seul `running` par job (replay même `idempotencyKey` = même réponse ; `running` frais < 10 min = 409 `conflict`), régénération seulement sur `force: true`.

### 2. État visible dans `jobs` / `job` / `claim`

- `listItem()` : ajouter `cvGenerationStatus: extras.cvGeneration?.status ?? (hasTailoredCv ? 'ready' : 'none')`.
- `jobDetail()` (donc `claim`) : ajouter `cvGeneration` complet. Ama doit pouvoir distinguer `none` (à générer), `running` (poller), `ready` (postuler), `failed` + raison (stop, prévenir Alex).
- `capabilities` : `generate-cv` apparaît dans `features` du scope apply (automatique si ajouté à `APPLY_ACTIONS`).

### 3. Réglages serveur (sortir du localStorage)

La génération serveur a besoin de ce que le client lit en localStorage : CV de base choisi, template, niveau ATS, règles, contact autoritaire, outils. Les persister côté serveur dans `user_metadata.cv_profile_json` (déjà lu par `profile()`, clé `__aux` = prefs UI portables : y ranger `cvSettings` ou à côté) et les synchroniser depuis le client quand Alex change un réglage. Défauts si absents : template `'minimal'`, niveau ATS `max` (défaut actuel de `generate-cv.js`), contact depuis le profil, CV de base = plus récent de `cvs`.
Contact par défaut pour Alex : email de candidature `devilangellus@gmail.com`, téléphone `0744723658`, LinkedIn `https://www.linkedin.com/in/devilalex/`, portfolio `https://deviloufr-ai.github.io/alexandreleblanc.github.io/`. Le CV de base contient encore `deviloufr@gmail.com` : le contact autoritaire doit gagner, c'est déjà le comportement du prompt.

### 4. Déclenchement automatique à l'ajout

- `add-job` : après insertion, lancer la même génération que §1 (sans attendre si le budget temps l'exige) et inclure `cvGeneration: { status }` dans la réponse. Paramètre optionnel `generateCv: false` pour opt-out explicite, défaut `true`.
- Idéalement même déclenchement pour tout import (extension, share intake, batch) : un seul point d'entrée serveur `ensureTailoredCv(userId, jobId)`.
- Le scoring suit la même logique : aujourd'hui il dépend du client. Si tu touches à ce chantier, aligne-le (score serveur à l'ajout, `extras.scoreDetails`), sinon laisse-le et note-le en TODO.

### 5. Design minimum du CV généré

Le template `'minimal'` existe déjà comme défaut ; le verrouiller comme contrat de sortie du markdown `cvSaved` :

Structure markdown stricte, parsable par n'importe quel renderer :
```markdown
# Prénom Nom
Ville · email · téléphone · LinkedIn · portfolio

## Profil
2-3 lignes, mots-clés du poste en tête.

## Expérience professionnelle
### Titre du poste
**Entreprise | mois année – mois année | Ville (remote)**
- Réalisation chiffrée, verbe d'action.
- …

## Compétences
**Catégorie** : item, item, item

## Formation
Diplôme, école, année

## Langues
Français natif · Anglais courant · Japonais courant
```

Règles dures, à mettre dans le prompt de `generate-cv.js` ET à valider en post-traitement serveur (rejeter/réparer avant écriture) :
- Titres `#`/`##`/`###` toujours sur leur propre ligne, ligne vide avant et après. Jamais de titre collé à un paragraphe, jamais de rôle en simple gras en fin de paragraphe.
- Aucun souligné (`<u>`), aucun tableau, aucune colonne, aucun emoji/icône, bullets `-` ASCII.
- Une seule colonne, sections standard (Profil, Expérience, Compétences, Formation, Langues), langue unique = langue de l'offre.
- Ligne contact unique sous le nom, valeurs autoritaires verbatim, cohérente avec l'email de candidature.
- Aucune info personnelle : pas de situation maritale, enfants, âge, photo. (« Marié, 2 enfants » est dans le CV de base actuel : le prompt doit le retirer, pas le recopier.)
- Dates sanity check : aucune date future, fin ≥ début, poste actuel = « présent » seulement si le CV de base le dit. Le CV de base dit « Solopreneur depuis avril 2026 » et dernier poste salarié fini juin 2025 : ne pas inventer de poste actuel, ne pas antidater.
- Bullets chiffrés préservés tels quels du CV de base (200k+ utilisateurs, 15+ apps, 10+ équipes…) ; jamais de métrique inventée (règle anti-fabrication existante).
- Longueur cible 1,5 à 2 pages rendues.

Rendu PDF : deux options, par ordre de préférence.
1. **Serveur** : rendre le PDF dans l'action (même design minimum : sans-serif propre, hiérarchie nette, filets de section discrets, marges 18 mm, aucun souligné) et exposer dans `claim`/`job` soit `cvPdfUrl` (storage Supabase, URL signée courte) soit `cvPdfBase64`. Ama dépose alors le PDF de l'app, zéro divergence de rendu.
2. Sinon, le markdown structuré ci-dessus suffit : Ama a corrigé son renderer local (`render_cv.py`, design minimum, titres jamais collés, extraction texte dans l'ordre vérifiée). Mais le rendu app reste la référence.

### 6. Lettre de motivation

Même traitement si simple : `extras.letterSaved` généré avec le CV (action `generate-cv` avec `letter: true`, ou déclenchement auto). Sinon, hors scope, Ama rédige la lettre comme aujourd'hui.

## Critères d'acceptation

1. `add-job` sur une offre avec JD accessible → dans les 2 minutes, `GET job` montre `hasTailoredCv: true`, `cvGeneration.status: 'ready'`, `cvSaved.markdown` conforme au contrat §5, sans ouvrir l'app.
2. `generate-cv` sur un job existant sans CV → même résultat ; second appel sans `force` → `ready` immédiat, aucun appel IA (vérifiable aux logs/coût).
3. Job sans JD récupérable → `failed/no_jd`, aucun `cvSaved` écrit, Ama peut le lire dans `claim`.
4. Le markdown généré ne contient ni `<u>`, ni tableau, ni date future, ni info maritale ; titres sur lignes propres (test regex).
5. Contact du CV = contact autoritaire serveur, caractère pour caractère.
6. Sync intacte : le job mis à jour par le serveur apparaît dans l'app au poll suivant sans écraser les champs client (merge extras, `updated_at`, pas de DELETE — règles de l'en-tête de `agent.js`).
7. Scope read : `generate-cv` → 403 `forbidden_scope`. Rate limit existant inchangé.
8. Tests : étendre `api/_lib/agent.test.js` (ready/idempotent, no_jd, conflict running, force, scope) + test du validateur markdown §5. `./gradlew` non concerné ; suite JS verte comme la CI.

## Hors scope

- Refonte des autres templates CV de l'app.
- Changement du modèle IA ou des niveaux ATS.
- Envoi de candidatures : ça reste Ama, qui ne postule qu'avec `cvGeneration.status === 'ready'`.
