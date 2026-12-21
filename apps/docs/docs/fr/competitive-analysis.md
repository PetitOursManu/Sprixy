---
title: Analyse concurrentielle
description: PixelLab, Retro Diffusion, SpriteKiln et SpriteCook comparés à Sprixy, et ce que Sprixy leur a emprunté.
source_hash: f5c92540904b
---

Étude réalisée le 23/11/2026 à partir des sites publics, de la documentation, des références d'API et des dépôts de
ces outils (sources à la fin). L'objectif était d'identifier les fonctionnalités pertinentes, **pas** de copier du code
propriétaire : Sprixy ne contient aucun code de ces produits. **SpriteCook** a été ajouté le 21/12/2026 à partir de son
site officiel, avec la même règle : des idées seulement, ni code ni texte.

## Positionnement en un coup d'œil

| | PixelLab | Retro Diffusion | SpriteKiln (brunocpf) | SpriteCook | **Sprixy** |
| --- | --- | --- | --- | --- | --- |
| Hébergement | SaaS | SaaS (+ extension Aseprite locale payante) | Local uniquement (ComfyUI) | SaaS (application web, API REST, MCP hébergé) ; aucune option auto-hébergée trouvée | **Auto-hébergé, sans GPU** |
| Tarification | Abonnement + API facturée à l'appel | Solde prépayé, à l'appel | Gratuit, demande ~24 Go de VRAM | Crédits : 40 gratuits tous les 30 jours ; 12 $ / 30 $ / 100 $ par mois pour 1 000 / 3 000 / 12 000 | **BYOK** (vos clés fal.ai, OpenRouter, Pixel Engine, Replicate, ou votre ComfyUI) |
| Modèles | Propriétaires | Propriétaires (styles personnalisés entraînables) | Z-Image Turbo, FLUX.2 klein, Qwen-Image-Edit, Wan 2.2 | Non listés ; la FAQ cite Nano Banana 2 Lite, la politique de confidentialité OpenAI, Google Gemini et xAI | **Tous** : catalogue sélectionné, tout modèle fal.ai par son identifiant, OpenRouter, Pixel Engine, Replicate, workflows ComfyUI |
| API / MCP | REST v2 + MCP hébergé | REST v2 + MCP hébergé | CLI / interface locale | REST + OpenAPI 3.1, MCP hébergé, plugin Claude avec skills | **REST + OpenAPI + MCP (distant et stdio) + client TS + webhooks + plugin Claude Code avec skills** |

« SpriteKiln » n'a pas de site produit officiel ; le projet le plus proche est le pack ComfyUI open source
`brunocpf/spritekiln`. Il existe aussi un autre `spritekiln` sans rapport (moteur de rendu procédural de la 3D vers des
sprites, MCP, exports vers les moteurs). La colonne SpriteCook reflète ses pages au 21/12/2026, les autres colonnes
l'étude du 23/11/2026.

## Matrice des fonctionnalités

| Fonctionnalité | PixelLab | Retro Diffusion | SpriteKiln | Sprixy |
| --- | --- | --- | --- | --- |
| Texte → sprite, préréglages de style | ✓ | ✓ (80–100 styles) | ✓ (37 préréglages) | ✓ types + direction artistique par projet |
| Vraie grille de pixels / palette verrouillée | ✓ | ✓ (« true grid ») | ✓ | ✓ moteur déterministe (gratuit) |
| Références de style | ✓ | ✓ (jusqu'à 9) | ✓ | ✓ (jusqu'à 4, modèles d'édition) |
| 4 / 8 directions | ✓ | ✓ (8) | ✓ | ✓ (vues ouest obtenues gratuitement par symétrie) |
| Animation à partir d'une image | ✓ (texte, squelette) | ✓ (préréglages de 4 à 16 images) | ✓ (Wan 2.2) | ✓ vidéo (Wan) ou méthode planche de sprites, palette verrouillée |
| Animation par squelette / points clés | ✓ | — | parties articulées | — (feuille de route) |
| Tilesets en autotiles de Wang | ✓ (coins, 16 tuiles, lower/upper) | ✓ (inside/outside) | ✓ (wang16, blob47) | ✓ jeux de coins de 16 tuiles et double grille à partir de 2 textures (gratuit) + terrains Godot + wangsets Tiled |
| Tuiles blob-47 / hexagonales / isométriques | ✓ (Tiles Pro) | ✓ | blob47 | ✓ blob-47, plateforme et isométrique (gratuit) ; hexagonales : feuille de route |
| Inpainting / retouche de zone | ✓ | ✓ | ✓ | ✓ retouche IA d'une sélection (pixels extérieurs intacts) |
| Suppression du fond | ✓ | ✓ | — | ✓ remplissage / couleur clé gratuits + BiRefNet |
| Outils de palette (réduction, conversion, Lospec) | ✓ | ✓ | ✓ | ✓ 9 préréglages, extraction, import .hex/.gpl, tramage |
| Entraînement de styles personnalisés | — | ✓ « My Styles » | — | ✓ entraînement de LoRA (fal.ai) + export pour entraînement externe |
| Éditeur de pixels intégré | ✓ (Pixelorama) | — | — | ✓ éditeur à calques avec images et pelure d'oignon |
| Intégration Aseprite | extension | extension | JSON Aseprite | ✓ export natif `.aseprite` (calques conservés) |
| Exports vers les moteurs | disposition de tileset Godot | — | normal maps Godot / Unity / Unreal | ✓ Godot (SpriteFrames, TileSet + terrains), Unity (.meta), Phaser, Tiled, GameMaker (images en bande) |
| Normal maps | ✓ | — | ✓ | — (feuille de route) |
| Coût avant chaque appel | grille de prix par appel | `check_cost` | n/a | ✓ estimations en direct + budgets / limites (HTTP 402) |

## SpriteCook (vérifié le 21/12/2026)

SpriteCook est un service hébergé qui génère et anime des graphismes de jeu 2D, en pixel art ou en 2D détaillée, depuis
une application web, une API REST et un serveur MCP hébergé. Le coût en crédits s'affiche avant chaque génération
(environ 8 à 12 pour une image, 20 à 26 pour une animation). Les générations du plan gratuit sont publiques ; les
fichiers pour les moteurs (paquets et atlas Unity, Godot, Phaser, Roblox) demandent un plan payant. Sa politique de
confidentialité (en vigueur au 17/11/2026) cite OpenAI, Google Gemini et xAI comme fournisseurs de modèles ; nous n'y
avons trouvé aucune option de refus de l'entraînement.

| Fonctionnalité | SpriteCook | Sprixy |
| --- | --- | --- |
| Personnages | ✓ vue de côté, vue de dessus en 4 directions, isométrique | ✓ taille, angle de caméra, perspective et proportions ; 4 ou 8 directions |
| Jeu de mouvements en un seul parcours | ✓ repos, marche, course, attaque + mouvements personnalisés | ✓ séries d'animations (actions × directions, préréglages modifiables, canevas commun, relance des échecs) |
| Nouveau look sur des animations existantes | non trouvé | ✓ repeinture avec masque alpha réappliqué, palette verrouillée, aperçu, changements de silhouette refusés |
| Tilesets | ✓ double grille de 15 pièces, blob de 47 pièces à partir d'une base de 17 (payant), plateforme, isométrique 2:1 | ✓ wang16, double grille, blob-47, plateforme, isométrique, gratuits et déterministes à partir de 2 textures |
| Exports de tilesets | Godot `.tres` (terrains ; isométrique en atlas seul), Unity `.unitypackage`, Tiled `.tsx` | Godot `.tres` + terrains (+ script de double grille), Tiled `.tsx`, Unity, GameMaker |
| Kits d'interface | ✓ boutons, panneaux, icônes, cadres, barres | ✓ description → maquettes → planche de composants → parties modifiables avec états et 9-slice → Godot, Unity, GameMaker, JSON |
| Préréglages / cohérence | ✓ préréglages privés, thème enregistré (palette, ambiance), asset de référence | ✓ direction artistique par projet, préréglages de génération, références |
| Agents | ✓ MCP hébergé, plugin Claude avec skills (connexion dans le navigateur), Codex et d'autres agents | ✓ MCP (distant ou local), plugin Claude Code avec skills (votre serveur, votre jeton) |
| Fichiers locaux depuis un agent | envoi par le MCP (skill) | ✓ chemin (serveur local) ou lien d'envoi à usage unique + `curl` (serveur distant), réimport d'une retouche avec ses images |
| Auto-hébergement, vos clés | — | ✓ |

## Ce que Sprixy a retenu de l'étude

- **Le vocabulaire de terrains lower/upper et le jeu de coins de 16 tuiles** — le standard de fait (PixelLab, Godot
  « Match Corners », wangsets de coins Tiled). Implémenté sous forme de générateur déterministe gratuit.
- **Retouche de zone / inpainting** — tous les concurrents l'ont ; implémenté avec une garantie stricte « rien ne
  change hors de la sélection » et le verrouillage de la palette.
- **Aseprite** — l'outil courant des artistes ; pris en charge par un export de fichier natif plutôt que par un
  plugin.
- **Transparence des coûts** — la vérification gratuite du coût de Retro Diffusion a conforté l'endpoint d'estimation
  de Sprixy, complété par des budgets.
- **De SpriteCook (des idées seulement)** — tout un jeu de mouvements en une demande (les séries d'animations de
  Sprixy), les kits d'interface comme fonctionnalité à part entière, les dispositions double grille et blob-47, et un
  plugin Claude qui associe le serveur MCP à de courts skills de méthode. Sprixy a écrit ses propres versions :
  tilesets déterministes gratuits, édition du 9-slice, et des skills qui travaillent avec votre serveur.

## Lacunes à combler ensuite (voir la feuille de route)

1. Animation pilotée par squelette / points clés (l'élément différenciant de PixelLab).
2. Tuiles hexagonales (les jeux blob-47, plateforme et isométrique sont faits).
3. Normal maps pour l'éclairage 2D (Godot, Unity URP 2D).
4. Des paquets pour les moteurs au-delà des fichiers : un paquet Unity avec des tuiles prêtes, des fichiers de projet
   GameMaker.

## Sources

- PixelLab : https://www.pixellab.ai/ · https://www.pixellab.ai/docs · https://www.pixellab.ai/docs/tools/create-tileset · https://www.pixellab.ai/pixellab-api · https://www.pixellab.ai/mcp
- Retro Diffusion : https://www.retrodiffusion.ai/ · https://www.retrodiffusion.ai/pricing · https://www.retrodiffusion.ai/styles/ · https://retrodiffusion.ai/app/guide/api · https://github.com/Retro-Diffusion/retro-diffusion-mcp
- SpriteKiln : https://github.com/brunocpf/spritekiln · https://github.com/LucasJRamos/spritekiln
- SpriteCook (lu le 21/12/2026) : https://www.spritecook.ai/ · https://www.spritecook.ai/pricing · https://www.spritecook.ai/ai-tileset-generator · https://www.spritecook.ai/pixel-art-api · https://www.spritecook.ai/claude · https://www.spritecook.ai/works-with · https://www.spritecook.ai/privacy
