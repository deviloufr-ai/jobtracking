# SmartJobTracker — règles agent : override explicite, submitted sans claim, correction de statut, refus

Date : 2026-12-23
Demande d'Alex : « Change les règles de smartjobtracker to suite our needs »
Contexte : des candidatures réellement envoyées restent affichées « À faire » parce que le claim/result a été refusé en `low_match` (Hiboo, Hostaway envoyées le 22/12, plus Teads, Adikteev, Didomi, Kameleoon, Club Employés, Aircall, EPAM, Pencil, Mimica). Le tracker doit refléter la réalité, jamais l'inverse. On ne renvoie jamais une candidature pour corriger un statut.

## Principe directeur

Les garde-fous (low_match, cooldown, cap journalier) protègent **avant** l'envoi. Ils ne doivent jamais empêcher d'enregistrer un fait déjà arrivé : un envoi confirmé, un refus reçu, une correction de statut décidée par Alex. Un blocage d'éligibilité n'est pas un blocage d'enregistrement.

## 1. Override explicite de low_match (avant envoi)

Aujourd'hui : `claim` renvoie 422 `low_match` sans issue, même quand Alex a vu les raisons et approuvé l'envoi malgré elles.

À implémenter :

- `POST /api/agent?action=claim` accepte un corps optionnel :
  ```json
  {
    "jobId": "...",
    "override": {
      "type": "low_match",
      "approvedBy": "user",
      "approvedAt": "2026-12-23T12:13:00+01:00",
      "note": "Raisons low_match montrées à Alex, envoi approuvé malgré elles"
    }
  }
  ```
- Règles :
  - L'override ne vaut que pour le type nommé. `low_match` n'écrase ni `company_cooldown`, ni `daily_cap`, ni un doublon déjà envoyé.
  - `approvedBy: "user"` est obligatoire : l'agent ne peut pas s'auto-approuver. Sans ce champ, comportement actuel inchangé (422).
  - L'override est journalisé sur le job : type, date, note, raisons low_match au moment de l'approbation. Visible dans le détail et l'historique.
  - Un override accordé reste valable pour ce job jusqu'à l'envoi ou l'abandon ; pas de re-demande à chaque tentative.
  - Le score et les raisons low_match restent affichés tels quels : l'override ne gonfle pas le score.
- Même mécanisme, types séparés, pour un éventuel override `company_cooldown` ou `daily_cap` si Alex le demande un jour explicitement — jamais implicite, jamais groupé avec low_match.

## 2. Submitted sans claim (après envoi confirmé)

Aujourd'hui : sans claim réussi, `result submitted` est refusé ; le statut reste `todo`.

À implémenter :

- `POST /api/agent?action=result` avec `outcome: "submitted"` réussit **toujours** quand l'envoi est confirmé, claim ou non, low_match ou non, cap atteint ou non.
- Corps accepté :
  ```json
  {
    "jobId": "...",
    "outcome": "submitted",
    "submittedAt": "2026-12-22T22:58:00+01:00",
    "confirmation": "Page de confirmation vue / email reçu / référence",
    "override": { "type": "low_match", "approvedBy": "user", "note": "..." }
  }
  ```
- Effets : statut `sent`, date d'envoi réelle (pas la date d'enregistrement si différente), confirmation stockée, override journalisé si fourni.
- Idempotent : un second `submitted` sur un job déjà `sent` renvoie 200 avec l'état existant, sans changer la date d'origine.
- Le cap journalier compte les envois réels du jour d'envoi, y compris ceux enregistrés après coup.

## 3. Correction de statut (rattrapage)

Nouvelle action agent, scope `apply` :

- `POST /api/agent?action=set-status`
  ```json
  {
    "jobId": "...",
    "status": "sent | rejected | rejected_ats | interview | reviewing | waiting | offer | cancelled | archived | todo",
    "effectiveAt": "2026-12-22T22:58:00+01:00",
    "reason": "Envoyée le 22/12, confirmation vue, statut resté todo à cause low_match",
    "source": "user | agent | email"
  }
  ```
- Aucun garde-fou d'éligibilité ne bloque `set-status` : c'est un enregistrement de fait, pas une autorisation d'envoyer.
- Toute transition est journalisée (ancien statut, nouveau, date effective, date d'enregistrement, raison, source). Pas de transition silencieuse.
- Retour au statut `todo` possible uniquement avec raison explicite (erreur d'enregistrement), pour éviter les ré-envois accidentels.
- L'UI expose la même correction en un tap depuis la carte du job, avec la raison pré-remplie quand elle est connue.

### Rattrapage immédiat à appliquer après livraison

Passer en `sent` (date réelle d'envoi, ne rien renvoyer) :
Hiboo et Hostaway (22/12), Teads, Adikteev, Didomi, Kameleoon, Club Employés, Aircall, EPAM, Pencil, Mimica.
Puis appliquer les refus déjà connus sur ces mêmes jobs (ex. Adikteev, Team.is, Yubo, EGYM, Dior) via le §4, sans écraser la date d'envoi.

## 4. Enregistrement des refus

Aujourd'hui : aucune action API pour marquer un refus ; les refus reçus par mail ne vivent pas dans le tracker.

À implémenter :

- `POST /api/agent?action=set-status` avec `status: "rejected"` (ou `rejected_ats` si refus automatique/ATS identifié), plus :
  ```json
  {
    "rejectedAt": "2026-12-23T09:04:00+01:00",
    "rejectionReason": "generic | role_filled | location | domain | seniority | salary | other",
    "rejectionNote": "Texte exact ou résumé fidèle du mail, sans interprétation ajoutée",
    "source": "email"
  }
  ```
- Le refus démarre le cooldown entreprise de 90 jours à partir de `rejectedAt` (pas de la date d'enregistrement).
- Un refus sur un job encore `todo` mais réellement envoyé corrige d'abord le statut en `sent` à la date d'envoi connue, puis `rejected` : l'historique garde les deux faits.
- Distinguer refus explicite (motif donné) et refus générique : le motif `generic` est une information en soi pour l'analyse, ne pas inventer de raison.

## 5. Cohérence des scores et des blocages

- Le score affiché, le score de match et les raisons `low_match` doivent raconter la même histoire : si les raisons sont des « nice-to-have » ou contredites par l'annonce (domaine « non requis », preuve existante au CV), le job ne doit pas être bloqué en `low_match`. Pondérer : essentiel manquant = blocage ; souhaitable manquant = simple faiblesse affichée.
- `applyEligible` / `ineligibleReason` dans les listes doivent exposer le type de blocage et ses raisons avant la proposition, pour que l'override soit demandé à Alex en amont, jamais découvert après son choix.
- Bug connu à corriger au passage : Team.is signalé `company_cooldown` alors qu'aucun autre job Team.is n'existe — suspicion de correspondance par sous-chaîne avec « Devoteam ». Le cooldown doit matcher l'entreprise exacte (identifiant normalisé), pas une sous-chaîne.

## 6. Critères d'acceptation

1. Claim `low_match` + override utilisateur → claim réussi, override journalisé, score inchangé.
2. Claim `low_match` sans override → 422 inchangé.
3. `result submitted` sans claim sur job `low_match` → statut `sent`, date réelle, idempotent au second appel.
4. `set-status` vers `sent`/`rejected` jamais bloqué par low_match/cooldown/cap ; transition journalisée avec raison.
5. Refus enregistré → cooldown 90 jours depuis la date du refus ; motif générique conservé tel quel.
6. Rattrapage : les 11 jobs listés au §3 affichent `sent` (puis `rejected` quand connu), aucun « À faire » faux parmi les envois confirmés.
7. Team.is n'est plus en faux cooldown.
8. Aucun de ces chemins ne déclenche d'envoi réel : enregistrement seulement.
