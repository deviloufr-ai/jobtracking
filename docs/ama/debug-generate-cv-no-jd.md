# Debug generate-cv : 422 no_job_description sur les jobs ajoutés par Ama

Date : 2026-12-16. Pour Claude Code, repo `deviloufr-ai/jobtracking` (lu à HEAD `c920d26`).
Contexte : le fix clé IA est en prod, `generate-cv` passe l'étape credentials, mais échoue
maintenant en `422 no_job_description` / reason `no_jd` sur les jobs ajoutés par Ama via
`add-job` le 2026-12-16. `jobDescription` est `null` sur ces jobs (vérifié : lemlist
`b165b57c-c1ca-4395-b59b-7a0f237dd0d7`, UpSlide `9608a6b2-da0a-46da-82a5-f731c69efb9b`,
Contentstack `d0c525fd-d068-45ce-8627-c2fee3c02e80`, et les 8 autres du même batch).

## Ce que fait déjà le code (vérifié, pas à réimplémenter)

- `api/_lib/agent.js` `addJob()` (l.288) accepte déjà `jobDescription` (string ≤ 100 000)
  et `location`, stockés en `job_description` / `extras.location`, puis déclenche
  `generateCv` sauf `generateCv: false`. Le helper d'Ama (`sjt.py add-job`) n'envoyait que
  company/position/url : c'est corrigé côté Ama, elle enverra désormais JD + location
  quand elle les a.
- `generateCv()` (l.393) a déjà un fallback : si `job_description` est vide, il appelle
  `fetchJd(row.url)` et persiste le texte récupéré. Plancher 120 chars, sinon
  `failWith('no_jd')` → 422 `no_job_description`.
- `api/_lib/fetchJd.js` : cas spécial LinkedIn (fragment guest), sinon fetch HTML générique
  + strip de tags, garde anti JS-shell (`looksUnusable` → 422 `JD_UNREADABLE`). Partagé
  avec `/api/fetch-jd` de l'app, où l'utilisateur peut coller la JD à la main quand ça
  échoue. L'extension, elle, scrape le DOM de la page ouverte : elle a la JD. Ama, en
  server-to-server, n'a ni DOM ni utilisateur pour coller.

## Pourquoi ça échoue sur ce batch

Les URLs stockées sont surtout des agrégateurs ou des pages SPA, illisibles en fetch brut :
Contentstack `contentstack.com/company/careers/8235003003?gh_jid=8235003003` (Greenhouse
embarqué), UpSlide via findajobai.com, Pelico via sesamers.com, refurbed via matcha.fm,
EGYM/Alira/Le Collectionist via rebond.pro, Botify via builtin.com, Fabriq homerun.co.
`fetchJd` ne connaît aucune API ATS : Ashby/Greenhouse/Lever rendent un shell JS, le texte
extrait est < 120 chars ou marqué JS, donc `no_jd`. Et l'erreur ne dit pas pourquoi :
`failWith('no_jd')` est appelé sans `detail`, impossible de distinguer fetch 500,
JD_UNREADABLE, ou texte trop court depuis l'API.

## Demandes (par ordre d'impact)

1. **APIs ATS publiques dans `fetchJd`** (avant le scrape générique, comme LinkedIn) :
   - Ashby : URL `jobs.ashbyhq.com/{org}/{jobId}` →
     `GET https://api.ashbyhq.com/posting-api/job-board/{org}` (filtrer sur `id = jobId`,
     champ `descriptionHtml`/`descriptionPlain`).
   - Greenhouse : `job-boards.greenhouse.io/{board}/jobs/{id}` et `?gh_jid={id}` →
     `GET https://boards-api.greenhouse.io/v1/boards/{board}/jobs/{id}` (champ `content`,
     HTML échappé à décoder). Pour `gh_jid` sur domaine custom (cas Contentstack), le
     board token n'est pas dans l'URL : tenter l'extraction JSON-LD (point 2), sinon
     laisser Ama fournir la JD (point 3).
   - Lever : `jobs.lever.co/{company}/{id}` →
     `GET https://api.lever.co/v0/postings/{company}/{id}` (`descriptionPlain` + `lists`).
   - Workable : `apply.workable.com/{account}/j/{shortcode}` →
     `GET https://apply.workable.com/api/v1/accounts/{account}/jobs/{shortcode}`.
   Tous via `safeFetch`/`assertSafeUrl` existants, timeout 8 s, jamais de throw.
2. **JSON-LD `JobPosting`** dans le scrape générique : beaucoup d'agrégateurs et de pages
   carrières embarquent `<script type="application/ld+json">` avec `description`. L'extraire
   avant le strip de tags (qui le supprime aujourd'hui) réglerait une partie des URLs
   agrégateurs sans API dédiée.
3. **`jobDescription` accepté par `generate-cv`** (pas seulement `add-job`) : si fourni et
   ≥ 120 chars, le persister en `job_description` puis générer. C'est le chemin de secours
   pour les 11 jobs déjà en base avec JD null : aujourd'hui Ama ne peut pas backfiller,
   `add-job` renvoie 409 conflict sur URL existante et `generate-cv` n'accepte pas de JD.
   Idem, en option : sur 409 `add-job`, si le job existant a `job_description` null et que
   le body en fournit une, la backfiller.
4. **`detail` sur `no_jd`** : passer à `failWith('no_jd', ...)` le statut/code de `fetchJd`
   (ex. `fetch 422 JD_UNREADABLE`, `fetch 500 HTTP 403`, `jd 87 chars < 120`) pour qu'Ama
   sache si elle doit fournir la JD elle-même ou si l'offre est morte.

## Critères d'acceptation

- `generate-cv` sur un job sans JD dont l'URL est Ashby/Greenhouse/Lever/Workable génère
  le CV et persiste `job_description`.
- `generate-cv` avec `jobDescription` dans le body sur un job existant (ex. lemlist
  `b165b57c`) persiste la JD et génère, sans recréer le job.
- Un échec `no_jd` porte un `detail` exploitable dans `cvGeneration` et dans la réponse 422.
- Aucune régression : LinkedIn guest, garde JS-shell et plancher 120 chars inchangés ;
  jamais de CV généré sans JD réelle, jamais de CV de base substitué.
- Tests dans la suite agent existante : URL Ashby/Greenhouse/Lever mockées, JSON-LD,
  backfill via generate-cv, detail no_jd.

Côté Ama en parallèle : `sjt.py add-job` enverra `jobDescription` et `location` quand
connus, et elle privilégiera les URL ATS officielles plutôt que les agrégateurs.
