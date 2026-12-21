---
title: Architecture
description: Comment Sprixy est construit : paquets, chaîne de génération, modèle de données et sécurité.
audience: [dev]
source_hash: d9ce498d486b
---

```
                 ┌───────────────────────────── apps/server (Fastify) ─────────────────────────────┐
 Browser ──────► │ /api/v1/*  REST (zod-validated, OpenAPI at /api/docs)                             │
 (apps/web)      │ /mcp       MCP Streamable HTTP (stateless) ─► @sprixy/mcp tools ─► REST (in-process)│
 Claude Code ──► │                                                                                  │
 Mocky / Muse ─► │  auth (session cookie | Bearer spx_ token)                                       │
                 │  services: assets · jobs · exports · budget · keys · artDirection · video        │
                 │  providers/: registry ─► fal.ts · openrouter.ts  (ProviderAdapter interface)     │
                 │  db/: node:sqlite + migrations          lib/: crypto · images (sharp, gifenc)    │
                 └──────────────────────┬────────────────────────────────┬──────────────────────────┘
                                        │                                │
                               @sprixy/core (pure TS)          DATA_DIR/  sprixy.db · files/<user>/…
```

## Paquets

| Paquet | Rôle | Remarques |
| --- | --- | --- |
| `@sprixy/core` | Moteur de pixel art déterministe | Aucune dépendance, travaille sur `RGBAImage {width,height,data}`. Le même code dans le serveur, le navigateur (éditeur, extraction de palette) et le MCP. |
| `@sprixy/client` | Client REST | Basé sur `fetch`, transport interchangeable (utilisé par l'endpoint MCP hébergé par le serveur via `app.inject`). |
| `@sprixy/mcp` | Serveur MCP | `createSprixyMcpServer(client)` + CLI stdio (`sprixy-mcp`). |
| `@sprixy/server` | API | Fastify 5, `fastify-type-provider-zod`, `node:sqlite`, `sharp` pour les codecs, `gifenc` pour le GIF, `fflate` pour le ZIP, `ffmpeg` pour les images des vidéos. |
| `@sprixy/web` | Interface | React 19, React Router 7, TanStack Query, design system CSS écrit à la main, éditeur sur canvas. |

## Chaîne de génération

1. **Planifier** (`services/jobs.ts → planJob`) : valider la spécification de la tâche, charger la direction
   artistique du projet, choisir le modèle (explicite → préférence du projet → défaut), résoudre les LoRA (uniquement
   celles dont la *famille* correspond au modèle), construire le prompt final
   (`services/artDirection.ts → buildPrompt`), préparer les images de référence (agrandies au plus proche voisin et
   aplaties sur une couleur clé), et calculer une estimation du coût de chaque appel au fournisseur.
2. **Contrôler** : présence de la clé de fournisseur (BYOK), limites de budget (`services/budget.ts`, HTTP 402).
3. **Exécuter** de façon asynchrone : la ligne de génération passe par `queued → running → succeeded | failed | canceled`.
   Le jeton de chaque requête au fournisseur est enregistré avec la génération (`provider_handle_json`) et géré par son
   adaptateur : les tâches en un seul appel reprennent après un redémarrage, et une tâche annulée l'est aussi chez le
   fournisseur.
4. **Post-traiter de façon déterministe** (`toSprite`) : suppression du fond par remplissage (ou BiRefNet sur
   demande), recadrage sur le contenu, pixellisation sur la grille native par échantillonnage à vote majoritaire,
   application / réduction de la palette (+ tramage), durcissement de l'alpha, nettoyage des pixels isolés, contour
   optionnel.
5. **Stocker** le résultat comme asset (PNG) et conserver la sortie brute de l'IA comme sa *source*, pour pouvoir la
   retraiter plus tard gratuitement.

Tâches en plusieurs étapes :

- **directions** – un appel d'édition par direction non symétrisable ; les vues orientées vers l'ouest sont des
  retournements horizontaux ; un asset planche est assemblé.
- **animate / video** – le sprite est complété par des marges, agrandi et aplati, puis envoyé à un modèle
  image-vers-vidéo ; les images sont extraites avec ffmpeg, nettoyées, pixellisées à la taille avec marges,
  verrouillées sur la palette, recadrées sur l'union de leurs contours et assemblées.
- **animate / sheet** – un modèle d'édition dessine une grille d'images ; les images sont découpées automatiquement
  (composantes connexes), ramenées à la densité de pixels de la source, alignées sur la ligne de base et assemblées.
- **animate / frames** – le sprite reçoit des marges (1,5×, rapport entre 1:2 et 2:1) et part à sa taille native vers
  un modèle d'images (Pixel Engine), après enregistrement d'une clé d'idempotence ; la planche renvoyée est découpée,
  verrouillée sur la palette et recadrée sur l'union des contours. Avec une pose d'arrivée, un modèle keyframes dessine
  les images intermédiaires.
- **reskin** – un contrôle de mots-clés refuse d'abord les changements de forme ; toute la planche (sur la couleur
  clé) part une seule fois vers un modèle d'édition ; la version repeinte est repixellisée à la taille de la planche,
  `reskinReport` (`@sprixy/core`) mesure la peinture hors silhouette, les trous et la cohérence des couleurs,
  `applyReskin` garde le masque alpha d'origine et (en mode strict) donne à chaque couleur d'origine une seule nouvelle
  couleur ; le résultat reste un brouillon jusqu'à ce que l'utilisateur l'accepte.
- **uikit** – étape `mockups` : des maquettes d'écran complètes à partir de la description (opaques, pixellisées à la
  taille de scène) ; étape `sheet` : la maquette choisie part une fois vers un modèle d'édition, les composants
  reviennent sur la couleur clé, détourés, pixellisés à la densité de pixels de la maquette et verrouillés sur ses
  couleurs ; `sliceUiSheet` (`@sprixy/core`) découpe les parties et devine les groupes, les états des boutons et les
  bords 9-slice.
- **series** – une génération par action × direction, reliées par `batch_id` ; le budget est vérifié pour toute la
  série, les unités (tâches seules, ou lots Pixel Engine partageant un appel via un `BatchGroup`) démarrent trois par
  trois, et quand tous les éléments sont terminés `unifyAnimations` (`@sprixy/core`) place toutes les animations sur un
  même canevas avec une même ligne de sol.
- **train** – les images du jeu de données sont agrandies (plus proche voisin), légendées et zippées, envoyées sur le
  stockage fal puis à un entraîneur ; la LoRA obtenue est enregistrée avec la famille de l'entraîneur.

## Modèle de données (SQLite)

`users`, `sessions`, `api_tokens`, `provider_keys` (chiffrées), `user_settings` (budgets), `projects` (direction
artistique en JSON), `assets` (fichier, fichier source, images en JSON, métadonnées en JSON, parent pour les
variantes), `asset_tags`, `collections`, `collection_assets`, `generations` (tâche, modèle, prompts, statut,
identifiants côté fournisseur, coûts estimé et réel), `loras`, `datasets`, `dataset_images` (avec `rights_confirmed`).

Les migrations sont uniquement additives (`apps/server/src/db/migrations.ts`, suivies avec `PRAGMA user_version`).

## Sécurité

- Clés de fournisseur : AES-256-GCM avec `SPRIXY_MASTER_KEY` ; seuls les 4 derniers caractères sont renvoyés,
  jamais la clé entière.
- Mots de passe : scrypt. Sessions : jetons aléatoires stockés hachés (SHA-256), cookies `HttpOnly; SameSite=Lax`.
- Jetons d'API (`spx_…`) : stockés hachés, ne peuvent être créés que depuis une session de navigateur, révocables.
- Chaque requête est limitée par `user_id` ; les chemins de fichiers sont résolus à l'intérieur de la racine de
  stockage.
- Les imports d'images distantes n'acceptent que des URL `https://` ou des URI `data:image/…`, avec des limites de
  taille.
