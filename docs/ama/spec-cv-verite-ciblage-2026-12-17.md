# Spec pour Claude Code — CV adapté sans invention, ciblage, et trois correctifs API

Date : 2026-12-17. Origine : analyse des mails de refus d'Alex (`analyse-refus-cv.md` côté Ama). Aucun refus ne donne de raison précise ; l'écart dominant inféré est un domaine vertical absent du profil (scores de match 45-62 contre scores ATS 85-92), plus des CV adaptés qui survendent. Alex a demandé d'appliquer les actions pour les prochaines candidatures.

## 1. Générateur de CV adapté contraint aux faits du CV de base (priorité haute)

Problème constaté les 16-17 déc. : le CV adapté revendique des compétences/domaines absents des expériences listées.

- Fabriq : accroche « manufacturing » sans expérience manufacturing.
- Salt : expérience POS / card-present / acquiring / terminaux OEM inventée.
- Morpho : custody / institutionnel inventés.
- Revolut : Financial Crime et métriques inventées.
- Mirakl : « LLM-based products » survendu.

Exigences :

1. Le générateur ne peut utiliser que des faits présents dans le CV de base / profil : employeurs, dates, domaines, compétences, métriques. Interdiction d'ajouter un domaine, une compétence, un employeur ou une métrique absents de la source, même si la JD l'exige.
2. Reformuler et réordonner est autorisé ; extrapoler ne l'est pas. Si une exigence essentielle de la JD n'a aucun fait source, le CV doit simplement ne pas la revendiquer (et idéalement le job doit porter un avertissement de match faible, voir §2).
3. Ajouter une passe de vérification après génération : chaque affirmation de l'accroche/résumé et des bullets doit être rattachable à une expérience listée ; sinon, régénérer ou retirer l'affirmation. Exposer le résultat dans l'API, par exemple `cvGenerationWarnings: ["unsupported_claim: manufacturing"]`, pour qu'Ama puisse bloquer l'envoi.
4. Titre unique : **Senior Product Manager** sur toutes les versions (pas d'alternance Project/Program/Product Manager, PO, Producer selon les versions).
5. Métriques fortes et prouvables à mettre en avant quand pertinentes, uniquement si elles figurent déjà au CV de base : 120K Pechat, SDK Rakuten 50M+, +25 % de vélocité SmartNews. Ne pas en inventer d'autres.
6. Corriger l'email fautif **`deviloulr@gmail.com`** présent dans le CV français de base du tracker (fait vérifié le 17 déc.). L'email de contact du CV est `deviloufr@gmail.com` ; l'email de candidature préféré est `devilangellus@gmail.com`.
7. Harmoniser la localisation entre versions : le CV de base dit « 60860 Beauvais », les adaptés « Région Parisienne ». Une seule formulation cohérente partout, à confirmer par Alex ; en attendant, ne pas alterner.
8. Dates Datachain : Alex a confirmé le 2026-12-17 que la fin de Datachain est à **janvier 2026** (et non juin 2025). Mettre à jour le CV de base/profil en conséquence, ce qui réduit le trou avant « Solopreneur depuis avril 2026 » à ~3 mois.

## 2. Ciblage : signaler les matchs faibles au lieu de les pousser

Domaines prouvables d'Alex : Web3/fintech, AdTech, gaming, mobile, SaaS B2B, IA avec SmartJobTracker comme preuve, Japon.
Domaines verticaux sans pont honnête, à écarter sauf match fort : manufacturing/frontline, retail/retail media, Data/ASO pur, marketplace, PaaS santé, industrie lourde, crédit institutionnel, parking, POS/card-present.

Exigences :

1. Quand le score de match est bas (seuil à calibrer, ordre de grandeur < 65) ou qu'une exigence essentielle de la JD est absente du profil, marquer le job `low_match` avec la raison (exigence manquante), et le rendre non éligible à l'auto-apply sans décision explicite d'Alex.
2. Le score ATS du CV généré ne doit jamais masquer un match faible dans l'UI/API : afficher les deux, match d'abord.

## 3. Trois correctifs API agent

### 3.1 Faux cooldown Team.is (substring)

Team.is (PO Senior, Boulogne) est bloquée en `company_cooldown` alors qu'aucun autre job Team.is n'existe dans le tracker ; suspicion : match par sous-chaîne avec « Devoteam » (refusée le 15 déc.). La candidature a été envoyée le 16 déc. via HelloWork avec l'accord d'Alex, mais reste `todo` car claim refusé (cooldown) puis result sans claim refusé (409).

Correctif : comparer les noms d'entreprise normalisés en égalité (ou token entier), pas en sous-chaîne ; « Team.is » ne doit pas matcher « Devoteam ». Ajouter un test de régression sur ce cas. Après correctif, Ama enregistrera Team.is en submitted sans la renvoyer.

### 3.2 Statut refus via l'API (cas Onepoint)

Onepoint a répondu le 16 déc. 19h58 (profil ne correspondant pas précisément, sans refus définitif) mais reste `reviewing` : l'API agent n'a aucune action pour passer un job en refusée/fermée hors claim+result blocked/failed.

Correctif : ajouter une action agent, scope apply, pour enregistrer une réponse employeur, par exemple `result` avec `outcome: "rejected"` et raison libre, ou une action `mark-status` limitée à `rejected` / `rejected_ats` / `cancelled`, avec note et date. Sans claim préalable quand il s'agit d'une réponse reçue après envoi.

### 3.3 Enregistrer submitted sans claim quand le cap a bloqué le claim

Team.is et Doctrine ont été envoyées et confirmées le 16 déc. au soir mais restaient `todo` : claims refusés pour `daily_cap`, puis `result` refusé 409 sans claim actif. Doctrine a pu être enregistrée le 17 après reset du cap ; Team.is reste bloquée par le faux cooldown (§3.1).

Correctif : permettre d'enregistrer un envoi déjà confirmé hors cap, par exemple `result` avec `outcome: "submitted"` et `already_sent: true` + date d'envoi réelle, sans consommer le cap du jour d'enregistrement et sans exiger de claim, en gardant une trace d'audit (qui, quand, preuve/confirmation). Objectif : le tracker reflète la réalité et aucun renvoi en double n'est tenté pour « corriger » un statut.

## Critères d'acceptation

- Un CV généré pour une JD manufacturing/POS/santé ne contient aucune revendication de ce domaine si le CV de base n'en contient pas ; l'avertissement `unsupported_claim` ou `low_match` est visible côté API.
- Email `deviloulr@gmail.com` absent de toutes les versions ; localisation identique partout ; titre Senior Product Manager partout.
- Team.is n'est plus en cooldown à cause de Devoteam ; test de régression présent.
- Ama peut passer Onepoint en refusée via l'API et enregistrer un envoi confirmé bloqué par le cap, sans renvoi.
- Aucun changement cassant du contrat `/api/agent` existant : ajouts rétrocompatibles, scopes read/apply inchangés.

## Implémenté (2026-12-17) — contrat pour Ama

Tout est additif ; scopes inchangés.

- **`generate-cv`** : après génération, une passe de vérification compare le CV adapté au CV de base (+ outils du profil et règles CV de l'utilisateur, considérés comme approuvés). Les affirmations sans source sont retirées. La réponse et `job` / `jobs` exposent `cvGenerationWarnings` (aussi dans `cvGeneration.warnings`) :
  - `removed_claim: <x>` — retirée du CV sauvegardé ;
  - `unsupported_claim: <x>` — **toujours présente** (le CV nettoyé était inutilisable) → ne pas envoyer ;
  - `missing_requirement: <x>` — exigence essentielle de la JD sans fait source → `low_match` ;
  - `verification_failed: <msg>` — vérification impossible → relire avant envoi.
  Le prompt de génération interdit aussi d'ajouter un domaine absent du CV de base, et la boucle de raffinement ATS ne pousse plus les mots-clés manquants « au plus proche ».
  Limite : la vérification ne tourne que sur `/api/agent` ; le bouton « Générer » de l'app a seulement le prompt durci.
- **`low_match`** : `jobs` / `job` exposent `lowMatch: { reasons } | null` (`score: <n>` si score de match < 65, plus les `missing_requirement`), puis `cvAtsScore` séparément (le match vient en premier). Un job `low_match` a `applyEligible: false`, `ineligibleReason: 'low_match'` ; `claim` le refuse (422). La décision explicite d'Alex = `request-apply` (ou « Postuler automatiquement » dans l'app), qui lève le blocage. L'auto-apply de l'app suit la même règle sur le score.
- **Cooldown** : égalité du token distinctif (`sameCompany`), plus de sous-chaîne. Team.is ≠ Devoteam (test de régression).
- **`result` + `alreadySent: true`** : `{ jobId, idempotencyKey, status: 'submitted', alreadySent: true, sentAt: 'YYYY-MM-DD', evidence: '<confirmation, ≤ 500>', note? }`. Pas de claim, pas de contrôle cap/cooldown, comptée sur le jour réel d'envoi (jamais sur le cap du jour d'enregistrement). Trace : `autoApply.alreadySent`, `evidence`, `recordedAt`. 409 si déjà enregistrée comme envoyée ; ne fait pas régresser un job déjà au-delà de `todo`.
- **`mark-status`** (POST, clé apply) : `{ jobId, status: 'rejected' | 'rejected_ats' | 'cancelled', date?: 'YYYY-MM-DD', note? }` → statut + entrée d'historique datée. Idempotent.

Non fait dans le code (données d'Alex, à corriger dans l'app — voir §1.4-1.8) : titre, email `deviloulr`, localisation, dates Datachain, métriques.
