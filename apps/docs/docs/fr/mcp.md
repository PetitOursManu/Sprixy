---
title: Serveur MCP
description: Laissez Claude Code ou n'importe quel client MCP créer, générer, retoucher, animer et exporter des assets.
audience: [dev]
source_hash: 65748ba33a90
---

Sprixy fournit un serveur [Model Context Protocol](https://modelcontextprotocol.io) officiel pour que des agents d'IA
(Claude Code, Claude Desktop, n'importe quel client MCP) puissent créer des projets, générer, retoucher, animer,
rechercher et exporter des assets de jeu.

Créez d'abord un jeton d'API : **Settings → API tokens** (Paramètres → Jetons d'API).

## Plugin Claude Code (recommandé)

Le dépôt est aussi une marketplace de plugins Claude Code. Le plugin se connecte au `/mcp` de votre serveur et ajoute
six courts skills de méthode (`basics`, `sprites`, `animations`, `tilesets`, `ui-kits`, `godot-export`). Définissez
deux variables d'environnement là où tourne Claude Code, puis installez :

```bash
export SPRIXY_URL=https://sprixy.example.com   # par défaut http://localhost:3210
export SPRIXY_TOKEN=spx_YOUR_TOKEN
```

```
/plugin marketplace add PetitOursManu/Sprixy
/plugin install sprixy@sprixy
```

Le `.mcp.json` du plugin lit ces deux variables (`${SPRIXY_URL:-http://localhost:3210}/mcp` et
`Bearer ${SPRIXY_TOKEN}`) : aucun secret n'est stocké dans le dépôt. Redémarrez Claude Code après les avoir modifiées ;
`/mcp` indique si `sprixy` est connecté. Le plugin se trouve dans
[`plugin/`](https://github.com/PetitOursManu/Sprixy/tree/main/plugin).

## Option A — à distance (hébergé par votre instance Sprixy)

Chaque serveur Sprixy expose un endpoint Streamable HTTP sans état sur `/mcp` :

```bash
claude mcp add --transport http sprixy https://sprixy.example.com/mcp \
  --header "Authorization: Bearer spx_YOUR_TOKEN"
```

## Option B — stdio en local

Depuis un clone de ce dépôt :

```bash
pnpm install && pnpm --filter @sprixy/mcp build
claude mcp add sprixy \
  --env SPRIXY_URL=https://sprixy.example.com \
  --env SPRIXY_TOKEN=spx_YOUR_TOKEN \
  -- node /path/to/Sprixy/packages/mcp/dist/cli.js
```

Une fois `@sprixy/mcp` publié sur npm (voir la feuille de route), la dernière ligne devient `-- npx -y @sprixy/mcp`.
En mode stdio, `sprixy_export_asset` peut écrire des fichiers directement sur le disque (`outputDir`) ; définissez
`SPRIXY_MCP_ALLOW_WRITE=false` pour le désactiver. Les outils qui prennent une image acceptent aussi un chemin local
`path` (`SPRIXY_MCP_ALLOW_READ=false` désactive la lecture de fichiers).

## Fichiers locaux avec un serveur distant

Un serveur distant ne peut pas lire votre disque. `sprixy_create_upload_link` renvoie un lien à usage unique (15
minutes) et les commandes `curl` et PowerShell qui envoient un fichier avec lui ; l'agent lance la commande dans son
terminal et récupère l'asset. Avec `assetId`, le lien réimporte une retouche faite dans Aseprite, LibreSprite ou tout
autre éditeur : les pixels sont remplacés et les images conservées (même taille exigée), ou enregistrés comme variante
avec `asNew`. Voir [Liens d'envoi](api.md#upload-links).

## Outils

| Outil | Coût | Description |
| --- | --- | --- |
| `sprixy_list_projects` | gratuit | Projets avec leur nombre d'assets et leurs palettes |
| `sprixy_get_project` | gratuit | Direction artistique complète d'un projet |
| `sprixy_create_project` | gratuit | Créer un projet avec une direction artistique |
| `sprixy_update_art_direction` | gratuit | Fusionner des modifications de la direction artistique |
| `sprixy_list_models` | gratuit | Modèles avec capacités, prix, qualité, vitesse, disponibilité de la clé |
| `sprixy_estimate_cost` | gratuit | Estimer n'importe quelle tâche avant de la lancer |
| `sprixy_get_usage` | gratuit | Dépenses et budgets |
| `sprixy_get_capabilities` | gratuit | Opérations de traitement, palettes, types, formats d'export |
| `sprixy_list_loras` | gratuit | LoRA préréglées, importées et entraînées |
| `sprixy_search_provider_models` | gratuit | Chercher dans le catalogue d'un fournisseur (fal.ai : tous les endpoints ; Replicate : modèles publics) |
| `sprixy_add_model` / `sprixy_configure_model` / `sprixy_list_added_models` / `sprixy_remove_model` | gratuit | Ajouter n'importe quel modèle par son identifiant ; Sprixy fait correspondre ses paramètres, vous confirmez les points ambigus |
| `sprixy_generate_asset` | payant | Générer des assets selon la direction artistique (renvoie des aperçus) ; réglages `character` (hauteur, angle de caméra, proportions) et `presetId` |
| `sprixy_list_presets` / `sprixy_save_preset` | gratuit | Préréglages de génération d'un projet |
| `sprixy_run_preset` | payant | Lancer une tâche depuis un préréglage (`estimateOnly: true` pour l'estimer) |
| `sprixy_create_variant` | payant | Variantes IA d'un asset (palette verrouillée) |
| `sprixy_generate_directions` | payant | Vues du personnage en 4/8 directions + planche |
| `sprixy_animate_asset` | payant | Animation par modèle vidéo, méthode planche de sprites, fiche personnage complète en 4 directions (marche / attaque / dégâts), ou images renvoyées par un modèle d'animation de pixel art (Pixel Engine ; `endAssetId` pour les images intermédiaires) |
| `sprixy_animate_series` / `sprixy_retry_series` | payant | Plusieurs actions × directions en un appel, même canevas et même ligne de sol ; relance des seules animations en échec |
| `sprixy_estimate_series` / `sprixy_get_series` / `sprixy_list_animation_presets` / `sprixy_save_animation_preset` | gratuit | Coût et suivi des séries, préréglages d'animation |
| `sprixy_reskin_asset` | payant | Nouvelle tenue, couleurs ou matière sur un sprite ou une animation, mêmes poses et même timing ; renvoie un aperçu en brouillon |
| `sprixy_accept_draft` / `sprixy_discard_draft` | gratuit | Garder ou jeter un brouillon |
| `sprixy_ui_kit_create` / `sprixy_ui_kit_choose` | payant | Kit d'interface : maquettes à partir d'une description, puis les composants de la maquette choisie sur une planche |
| `sprixy_ui_kit_use_sheet` / `sprixy_ui_kit_get` / `sprixy_ui_kit_update_parts` / `sprixy_ui_kit_finalize` / `sprixy_ui_kit_export` | gratuit | Votre propre planche, revue des parties, kit final, exports (JSON, Godot, Unity) |
| `sprixy_remove_background_ai` | payant | Détourage BiRefNet |
| `sprixy_edit_region` | payant | Repeindre un rectangle (inpainting), palette verrouillée |
| `sprixy_get_generation` / `sprixy_list_generations` / `sprixy_cancel_generation` | gratuit | Suivi des tâches |
| `sprixy_search_assets` / `sprixy_get_asset` / `sprixy_update_asset` | gratuit | Bibliothèque |
| `sprixy_import_image` | gratuit | Import (URL, URI data ou chemin local `path` en stdio) + conversion optionnelle en pixel art |
| `sprixy_create_upload_link` | gratuit | Lien à usage unique + commande `curl` pour envoyer un fichier local à un serveur distant (nouvel asset ou retouche) |
| `sprixy_replace_asset_image` | gratuit | Remplacer les pixels d'un asset par une retouche (chemin local ou URI data PNG), images conservées |
| `sprixy_process_asset` | gratuit | Chaîne de traitement déterministe |
| `sprixy_slice_spritesheet` | gratuit | Découper et aligner les images |
| `sprixy_build_tileset` | gratuit | Tileset Wang 16, dual-grid, blob-47, plateforme ou isométrique à partir de deux textures |
| `sprixy_build_autotile` | gratuit | Jeu de terrains Wang de 16 tuiles à partir de deux textures |
| `sprixy_export_asset` | gratuit | PNG / GIF / WebP / planche de sprites / ZIP / Godot / Unity / Phaser / Aseprite / GameMaker |

Les outils payants s'exécutent avec les propres clés de fournisseur de l'utilisateur et respectent les budgets
configurés dans Sprixy (une tâche qui les dépasserait échoue avec `BUDGET_EXCEEDED`). Les outils de génération
attendent la fin de la tâche par défaut (`wait: false` pour rendre la main immédiatement) et renvoient des aperçus PNG
agrandis sous forme de contenu image. Ils acceptent tous `maxCostUsd`, le maximum que vous acceptez de payer : il est
obligatoire quand `sprixy_estimate_cost` répond `needsCostCap: true` (prix inconnu) et refuse une tâche estimée
au-dessus.

## Exemples de prompts pour Claude Code

- « Crée un projet Sprixy *Neon Runner* avec la palette Sweetie 16 et des sprites 32×32 en vue de côté, puis génère un
  personnage de coursier à capuche et exporte-le pour Godot dans `./assets/sprites`. »
- « Estime le coût d'un cycle de marche pour l'asset ast_… avec la méthode vidéo, puis lance-le s'il coûte moins de
  0,50 $. »
- « Trouve tous mes assets `enemy`, applique-leur la palette du projet et un contour noir, et exporte-les en atlas
  Phaser. »
