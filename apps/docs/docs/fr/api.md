---
title: API REST
description: Tous les endpoints, l'authentification, les spécifications de tâches, les webhooks et les outils de traitement gratuits — pour Mocky, Muse ou n'importe quel client.
audience: [dev]
source_hash: dc7bf3acef27
---

La référence complète et toujours à jour est générée à partir des schémas du serveur : **`/api/docs`** (Swagger UI)
et **`/api/docs/json`** (OpenAPI 3.1).

## Authentification

Créez un jeton dans **Settings → API tokens** (Paramètres → Jetons d'API) et envoyez-le comme jeton bearer :

```
Authorization: Bearer spx_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

Les erreurs ont toujours la forme `{ "error": { "code": "…", "message": "…", "details"?: … } }`. Codes notables :
`MISSING_API_KEY` (aucune clé de fournisseur configurée), `BUDGET_EXCEEDED` (HTTP 402), `PROVIDER_ERROR`,
`VALIDATION_ERROR`.

## Parcours type pour un outil externe (Mocky, Muse…)

```bash
H='Authorization: Bearer spx_…'

# 1. A project carries the art direction
curl -s -X POST $SPRIXY/api/v1/projects -H "$H" -H 'Content-Type: application/json' -d '{
  "name": "Mocky demo",
  "artDirection": { "palette": { "presetId": "endesga-32" }, "spriteSize": { "width": 32, "height": 32 }, "perspective": "side" }
}'

# 2. Estimate (no cost) then start a job
curl -s -X POST $SPRIXY/api/v1/generations/estimate -H "$H" -H 'Content-Type: application/json' \
  -d '{"task":"generate","projectId":"prj_…","kind":"icon","prompt":"a golden key","count":2}'
curl -s -X POST $SPRIXY/api/v1/generations -H "$H" -H 'Content-Type: application/json' \
  -d '{"task":"generate","projectId":"prj_…","kind":"icon","prompt":"a golden key","count":2}'
# → 202 { "id": "gen_…", "status": "queued", "estimatedCost": 0.0105, … }

# 3. Poll until succeeded / failed
curl -s $SPRIXY/api/v1/generations/gen_… -H "$H"
# → { "status": "succeeded", "outputAssetIds": ["ast_…", "ast_…"], "actualCost": 0.0105, … }

# 4. Download in the format you need
curl -s -o key.png      "$SPRIXY/api/v1/assets/ast_…/export?format=png&scale=4" -H "$H"
curl -s -o key_godot.zip "$SPRIXY/api/v1/assets/ast_…/export?format=godot" -H "$H"
```

Avec le client TypeScript :

```ts
import { SprixyClient } from '@sprixy/client';

const sprixy = new SprixyClient({ baseUrl: process.env.SPRIXY_URL!, token: process.env.SPRIXY_TOKEN! });
const job = await sprixy.run({ task: 'generate', projectId, kind: 'character', prompt: 'a goblin archer', count: 1 });
if (job.status === 'succeeded') {
  const png = await sprixy.download(`/api/v1/assets/${job.outputAssetIds[0]}/export?format=png&scale=4`);
}
```

## Spécifications des tâches (`POST /api/v1/generations`)

| task | Obligatoire | Options principales |
| --- | --- | --- |
| `generate` | `projectId`, `kind` (`sprite` `character` `object` `environment` `tileset` `texture` `ui` `icon`), `prompt` | `count` 1–4, `modelId`, `width`/`height` (px natifs), `referenceAssetIds`, `loras` `[{loraId, scale}]`, `seed`, `postprocess` `{removeBackground: flood\|ai\|none, pixelize, palette: project\|auto\|none, maxColors, dither, outline, cleanup}`, `tags`, `name` |
| `variant` | `assetId`, `prompt` | `count`, `modelId`, `strength` (modèles img2img), `lockPalette` (true par défaut), `loras`, `seed` |
| `directions` | `assetId` | `directions` 4\|8, `baseDirection` south\|east, `modelId`, `lockPalette` |
| `animate` | `assetId`, `action` (inutile pour `charsheet`) | `method` video\|sheet\|charsheet\|frames (`charsheet` : planche marche / attaque / dégâts en 4 directions en un seul appel, voir [Fournisseurs](providers.md#character-sheet-method-qwen-image-edit-2511-lora) ; `frames` : un modèle d'animation de pixel art renvoie les images, voir [Pixel Engine](providers.md#pixel-engine)), `endAssetId` (frames : pose d'arrivée, images intermédiaires dessinées par un modèle keyframes), `frames` 2–24, `fps`, `modelId`, `resolution`, `lockPalette` |
| `removeBg` | `assetId` | `modelId` |
| `inpaint` | `assetId`, `prompt`, `rect` `{x,y,w,h}` | `image` (URI data PNG des pixels non enregistrés), `modelId`, `lockPalette`, `seed` — les pixels hors de `rect` ne sont jamais modifiés |
| `reskin` | `assetId`, `prompt` (nouvelle tenue, couleurs ou matière) | `consistency` strict\|free, `palette` auto\|project, `modelId`, `seed`. Les changements de forme sont refusés (`400 SILHOUETTE_CHANGE`) ; le résultat est un **brouillon** (`draft: true`), caché de la bibliothèque et du catalogue jusqu'à `POST /api/v1/assets/:id/accept` (ou `DELETE` pour le jeter). `extra` indique `leak`, `holes`, `colorConsistency` |
| `train` | `name`, `datasetId` | `modelId` (entraîneur), `steps`, `learningRate`, `triggerWord`, `trainingType`, `projectId` |

`generate` accepte aussi **`character`** pour `kind: "character"` : `{ height?: 8–256 px ou null, cameraAngle?: overhead|high|three-quarter|low, proportions?: chibi|stylized|realistic, perspective? }`, par-dessus les valeurs par défaut `artDirection.character` du projet. Le personnage est dessiné exactement à `height` pixels de haut ; sans `width`/`height` explicites, le canevas s'agrandit au multiple de 8 supérieur à `height + 2`.

Toutes les tâches acceptent aussi **`maxCostUsd`**, le maximum que vous acceptez de payer pour la tâche. Une tâche
estimée au-dessus est refusée (`402 BUDGET_EXCEEDED`). Quand le prix est inconnu — `POST /api/v1/generations/estimate`
répond alors `needsCostCap: true` — la tâche est refusée avec `409 COST_UNKNOWN` si vous ne passez pas `maxCostUsd` :
ce plafond compte dans vos budgets et devient le coût enregistré si le fournisseur n'en renvoie pas
(`costSource: "ceiling"`).

## Modèles ajoutés par identifiant {#models-added-by-id}

| Endpoint | Rôle |
| --- | --- |
| `GET /api/v1/providers/:provider/models/search?q=&category=&cursor=` | Chercher dans le catalogue du fournisseur (fal.ai : tous les endpoints) ; `added` marque les vôtres |
| `POST /api/v1/models/custom` | `{ provider, endpoint, choices? }` : lire le schéma du modèle, faire correspondre ses paramètres et l'enregistrer (`201`). `status` : `ready`, ou `needs_confirmation` avec des `choices` à trancher. `422 MODEL_INCOMPATIBLE` avec la raison quand Sprixy ne peut pas l'utiliser |
| `GET /api/v1/models/custom?provider=` | Vos modèles ajoutés : capacités, correspondance (`usedFields`), `choices` en attente, `warnings`, `price` |
| `PATCH /api/v1/models/custom/:id` | `{ name?, choices?: { image?, capability? }, refresh? }` : renommer, trancher les choix, ou relire le schéma et le prix |
| `DELETE /api/v1/models/custom/:id` | Le retirer (les assets créés avec lui sont conservés) |

Les modèles ajoutés s'utilisent comme les autres avec `modelId: "fal:custom/<endpoint>"` (encodé dans une URL),
ou `replicate:custom/<owner>/<name>` pour Replicate.

## ComfyUI auto-hébergé {#comfyui}

| Endpoint | Rôle |
| --- | --- |
| `GET /api/v1/comfyui/workflows` | Workflows disponibles comme modèles (`comfyui:<id>`), pour tous les comptes |
| `GET` / `PUT /api/v1/admin/comfyui` | Admin : URL du serveur (`baseUrl`, `null` pour le déconnecter) et `authHeader` facultatif ; vérifiée avec `GET /system_stats` avant l'enregistrement |
| `POST /api/v1/admin/comfyui/workflows` | Admin : importer `{ name, description, capability: txt2img\|edit\|img2img\|removeBg, workflow (format API), io: { prompt?, negativePrompt?, image?, seed?, width?, height?, strength?, batch?: {node, field}, output: "<id de nœud>" } }` ; `422 INVALID_WORKFLOW` liste les problèmes |
| `GET` / `PUT` / `DELETE /api/v1/admin/comfyui/workflows/:id` | Admin : lire (avec le JSON), remplacer, supprimer |

## Préréglages de génération {#generation-presets}

| Endpoint | Rôle |
| --- | --- |
| `GET /api/v1/projects/:id/presets` | Préréglages d'un projet |
| `POST /api/v1/projects/:id/presets` | `{ name, description?, task: generate\|variant\|directions\|animate, spec }` : les réglages sont validés avec le schéma de la tâche ; les champs propres à une exécution (`assetId`, `seed`, `maxCostUsd`…) ne sont pas enregistrés |
| `GET` / `PUT` / `DELETE /api/v1/presets/:id` | Lire, remplacer, supprimer |
| `POST /api/v1/presets/:id/estimate` · `POST /api/v1/presets/:id/run` | Estimer ou lancer la tâche ; le corps contient les champs de l'exécution (`prompt`, `assetId`, `count`, `maxCostUsd`…), qui l'emportent sur le préréglage |

## Séries d'animations {#animation-series}

| Endpoint | Rôle |
| --- | --- |
| `GET /api/v1/animation-presets?projectId=` | Préréglages intégrés (`idle`, `walk`, `run`, `attack`, `jump`, `hurt`, `death`, avec vos modifications) et les vôtres |
| `POST /api/v1/animation-presets` | Créer `{ name, action, frames, fps, loop, projectId? }` |
| `PUT` / `DELETE /api/v1/animation-presets/:id` | Modifier (un identifiant intégré enregistre votre version) / supprimer (revient à l'original) |
| `POST /api/v1/series/estimate` | Coût par animation et total, et les animations regroupées en lot |
| `POST /api/v1/series` | `{ assetId, directions?: { south: "ast_…", east: "ast_…" }, actions: [{ presetId?, action?, name?, frames?, fps?, loop? }], method: frames\|video\|sheet, modelId?, lockPalette, sharedCanvas, maxCostUsd? }` → `202` |
| `GET /api/v1/series?projectId=&assetId=` · `GET /api/v1/series/:id` | Statut (`running`, `finishing`, `succeeded`, `partial`, `failed`), `canvas` commun et, par animation : statut, tentatives, coût, asset produit |
| `POST /api/v1/series/:id/retry` | Relancer uniquement les animations en échec ou annulées (`{ maxCostUsd? }`) |
| `POST /api/v1/series/:id/cancel` | Annuler les animations encore en cours |

Le budget et la limite quotidienne de tâches sont vérifiés pour toute la série avant tout lancement (`402`), et un
prix inconnu demande `maxCostUsd` pour toute la série (`409 COST_UNKNOWN`). Chaque animation est une génération avec
`batch_id` = l'identifiant de la série. Les animations Pixel Engine v1.1 / Frame Engine partent par lots de 2 à 10
(`/animate-batch` : 20 crédits pour la première tâche, facturée même en cas d'échec, 12 pour les autres).

## Kits d'interface {#ui-kits}

| Endpoint | Rôle |
| --- | --- |
| `POST /api/v1/ui-kits` | `{ projectId, name, brief, mockups: 0–4, modelId?, maxCostUsd? }` : démarrer un kit et générer des maquettes (0 : partir de votre propre planche) |
| `GET /api/v1/projects/:id/ui-kits` · `GET /api/v1/ui-kits/:id` | Les kits ; pour un kit : `step` (`mockups`, `sheet`, `review`, `final`), maquettes, planche, `parts`, `jobs` |
| `POST /api/v1/ui-kits/:id/mockups` | D'autres maquettes `{ count }` |
| `POST /api/v1/ui-kits/:id/choose` | `{ assetId }` : dessiner les composants de cette maquette sur une planche (payant), puis la découper en parties |
| `POST /api/v1/ui-kits/:id/sheet` | `{ assetId }` : utiliser votre propre planche de composants (gratuit) |
| `POST /api/v1/ui-kits/:id/slice` | Redécouper la planche (`mergeDistance`, `minArea` ; efface les modifications) |
| `PUT /api/v1/ui-kits/:id/parts` | `{ parts: [{ id, name, group, state: normal\|hover\|pressed\|disabled\|null, rect: {x,y,w,h}, slice9: {left,top,right,bottom}\|null }] }` ; les rectangles restent dans la planche et les bords laissent un centre |
| `POST /api/v1/ui-kits/:id/finalize` | Asset final du kit (une image par partie nommée) |
| `GET /api/v1/ui-kits/:id/export?format=json\|godot\|unity\|gamemaker` | ZIP : PNG + manifeste + un PNG par partie / `StyleBoxTexture` par partie + `Theme` / bords des sprites dans le `.meta` |
| `POST /api/v1/ui-kits/:id/estimate` | `{ stage: mockups\|sheet, count }` |

## Webhooks

Ajoutez `"webhookUrl": "https://…"` à `POST /api/v1/generations` pour être appelé à la fin de la tâche au lieu
d'interroger le serveur. Sprixy envoie en POST `{ "event": "generation.finished", "data": <generation> }` avec les
en-têtes `X-Sprixy-Event`, `X-Sprixy-Timestamp` et `X-Sprixy-Signature: sha256=<hex>`, où la signature vaut
`HMAC_SHA256(secret, timestamp + "." + rawBody)`. Obtenez (ou renouvelez) votre secret avec
`GET /api/v1/webhooks/secret`. La livraison est retentée 4 fois avec un délai croissant ; le résultat est enregistré
sur la génération.

```js
// Node verification example
const expected = crypto.createHmac('sha256', SECRET).update(`${req.headers['x-sprixy-timestamp']}.${rawBody}`).digest('hex');
const ok = req.headers['x-sprixy-signature'] === `sha256=${expected}`;
```

## Solde des fournisseurs

`GET /api/v1/providers/balance` renvoie le solde prépayé restant de chaque fournisseur (`status` : `ok`,
`needs_billing_key`, `unavailable`, `not_configured`, `shared` quand le compte utilise la clé d'un administrateur),
mis en cache 60 s (`?fresh=true` pour l'actualiser) et
actualisé après chaque tâche. fal.ai ne montre la facturation qu'aux clés de portée ADMIN : enregistrez-en une avec
`PUT /api/v1/keys/fal/billing {"key": "…"}` — elle est vérifiée, chiffrée et sert uniquement à lire le solde
(`DELETE` la supprime). OpenRouter indique les crédits du compte ou la limite restante de la clé.

Les fournisseurs qui facturent en crédits (Pixel Engine) les convertissent avec votre taux :
`GET /api/v1/providers/:provider/settings` et `PUT` avec `{ "usdPerCredit": 0.005 }` (`null` = valeur par défaut,
0,01 $). `GET /api/v1/providers` l'indique dans `credits`.

## Administration {#administration}

Réservé aux administrateurs (`403` sinon). Voir [Utilisateurs et enveloppes](users.md).

| Endpoint | Rôle |
| --- | --- |
| `GET /api/v1/admin/users` | Les comptes avec leur rôle, leur enveloppe, leurs clés, leurs dépenses du jour et du mois, et les totaux |
| `POST /api/v1/admin/users` | Créer un compte : `email`, `name`, `password`, `role`, `monthlyCapUsd`, `dailyCapUsd`, `sharedKeys` |
| `PATCH /api/v1/admin/users/:id` | Modifier `name`, `role`, `password`, `disabled`, `monthlyCapUsd`, `dailyCapUsd`, `sharedKeys` |
| `DELETE /api/v1/admin/users/:id` | Supprimer le compte et tout ce qu'il possède (`409` tant qu'une tâche est en cours) |

`GET /api/v1/usage` renvoie l'enveloppe du compte dans `limits` ; une tâche qui la dépasserait échoue avec
`402 BUDGET_EXCEEDED`.

## Catalogue pour les applications reliées

Vue en lecture seule des projets partagés avec des applications (Mocky…), pour les jetons de catalogue
(`scope: "catalog"`). Voir [Utiliser vos assets dans Mocky](connected-apps.md#lapi-du-catalogue).

## Endpoints gratuits (sans appel à l'IA)

| Endpoint | Rôle |
| --- | --- |
| `POST /api/v1/tools/process` | Sans état : `{ image: https URL or data URI, steps: [...] }` → URI data PNG. Idéal pour convertir n'importe quelle image en pixel art. |
| `POST /api/v1/tools/detect-grid` | Détecter la grille de pseudo-pixels d'une image agrandie. |
| `POST /api/v1/assets/import` | Importer depuis une URL / un URI data avec une chaîne de traitement optionnelle. |
| `POST /api/v1/uploads` · `PUT /api/v1/uploads/:token` | [Lien d'envoi](#upload-links) pour les fichiers locaux. |
| `POST /api/v1/assets/:id/process` | Chaîne de traitement sur un asset : `preview`, `replace` ou `new` (variante). |
| `POST /api/v1/assets/:id/slice` | Découpage de planche de sprites (grille / auto) + alignement des images. |
| `POST /api/v1/animations` | Construire une animation à partir de plusieurs assets. |
| `POST /api/v1/tilesets` | Tileset à partir de deux assets de texture : `type` wang16\|dualgrid\|blob47\|platform\|isometric, `lowerAssetId`, `upperAssetId`, `lowerName`, `upperName`, `tileSize`, `seed`, `roughness`, `edge` ; `preview: true` renvoie un URI data et la correspondance des tuiles (`terrain`). Le `meta.terrain` de l'asset pilote les exports Godot et Tiled. `POST /api/v1/tilesets/wang` fait la même chose avec `type: wang16`. |
| `GET /api/v1/datasets/:id/export` | ZIP du jeu de données pour l'entraînement de LoRA externe (images + légendes + metadata.jsonl). |
| `POST /api/v1/assets/batch` | Actions groupées : tag / favori / déplacement / collection / suppression / traitement. |
| `GET /api/v1/meta` | Opérations de traitement avec leurs paramètres, préréglages de palette, types, formats d'export. |

Les étapes de la chaîne de traitement s'écrivent `{ "op": "...", ...params }`, par exemple :

```json
[
  { "op": "removeBackground", "tolerance": 14 },
  { "op": "pixelize", "width": 48, "height": 48 },
  { "op": "applyPalette", "presetId": "db32", "dither": "bayer4", "ditherStrength": 0.5 },
  { "op": "removeOrphans" },
  { "op": "outline", "color": "#1a1c2c" }
]
```

## Formats d'export (`GET /api/v1/assets/:id/export?format=…&scale=…`)

`png`, `gif`, `webp`, `aseprite` (calques conservés s'il a été modifié dans Sprixy), `json` (atlas), `spritesheet`
(zip : PNG + atlas JSON), `zip` (tout + images), `godot` (PNG + `.import` + SpriteFrames ou TileSet `.tres`), `unity`
(PNG + `.meta` avec rectangles de sprites, filtre Point), `phaser` (PNG + atlas JSON + JSON d'animations + extrait de
code de chargement), `gamemaker` (une bande horizontale `spr_<nom>_stripN.png` que l'IDE de GameMaker découpe en N
images à l'import, ou un PNG de tile set avec une première rangée vide, plus un README avec la vitesse d'animation,
l'origine et les voisins de chaque tuile pour les auto tiles). `POST /api/v1/exports` exporte plusieurs assets d'un
coup.

## Liens d'envoi {#upload-links}

Un agent relié à un Sprixy distant (MCP en HTTP) ne peut pas lire le disque de l'utilisateur. Un lien d'envoi reçoit
les octets bruts d'une image depuis un simple `curl`, sans le jeton d'API :

| Endpoint | Rôle |
| --- | --- |
| `POST /api/v1/uploads` | `{ projectId, name?, kind?, pipeline? }` crée un asset ; `{ assetId, asNew?, name? }` remplace ses pixels (une retouche garde les images : même taille exigée si l'asset en a) ou, avec `asNew`, l'enregistre comme variante. Renvoie `url`, `expiresAt` et des commandes `curl` / `powershell` prêtes à lancer. |
| `PUT /api/v1/uploads/:token` | Le fichier image comme corps brut (`Content-Type: application/octet-stream`, PNG, WebP, JPEG ou GIF, 30 Mo max). Renvoie l'asset. |

Un lien sert une fois et pendant 15 minutes ; une image refusée (mauvaise taille, pas une image) le laisse utilisable.
Erreurs : `UPLOAD_USED` (409), `UPLOAD_EXPIRED` (410), `UPLOAD_NOT_FOUND` (404). Les liens utilisent
`SPRIXY_PUBLIC_URL` quand elle est définie, sinon l'adresse à laquelle la requête est arrivée.

```bash
curl -sS -X PUT -H "Content-Type: application/octet-stream" --data-binary @hero_walk.png "https://sprixy.example.com/api/v1/uploads/upl_…"
```

## Indépendance

Sprixy ne dépend ni de Mocky ni de Muse. Ils s'intègrent via cette API publique comme n'importe quel autre client ;
tout logiciel capable d'envoyer des requêtes HTTP peut utiliser Sprixy comme moteur de génération d'assets.
