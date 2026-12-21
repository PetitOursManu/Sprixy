---
title: Guide d'utilisation
description: Projets, direction artistique, génération, bibliothèque, édition, animation, autotiles et exports.
audience: [user]
source_hash: c82dd3400d8f
---

## Projets et direction artistique

Un projet regroupe les assets d'un jeu et porte sa **[[direction artistique|art-direction]]**, modifiable dans
**Art direction** (Direction artistique) :

- **Palette** — un préréglage (Endesga 32, PICO-8, Sweetie 16…), des couleurs extraites d'une image, ou un fichier
  `.hex` / `.gpl`. Avec *enforce* (imposer), chaque résultat y est ramené.
- **Tailles** — tailles natives des sprites, icônes, tuiles et scènes. Les résultats sont alignés sur ces grilles.
- **Perspective, éclairage, ombrage, niveau de détail, contour** — inscrits dans chaque prompt.
- **Références** — jusqu'à quatre images de la bibliothèque que les modèles d'édition imitent.
- **Modèles et [[LoRA|lora]] préférés** — utilisés sauf indication contraire d'une tâche.

:::why Pourquoi ne décrire que le sujet ?
Sprixy construit le prompt complet à partir de la direction artistique : « pixel art game character sprite of …, 32x32,
top-down view, cel shading, 1-pixel outline, limited palette (Endesga 32), plain flat magenta background… ». Vous
écrivez « un archer gobelin » ; la cohérence vient toute seule. Le prompt exact s'affiche sous les résultats.
:::

## Générer

**Generate** (Générer) prend un type (Character, Sprite, Object, Environment, Tileset, Texture, UI, Icon), un prompt,
un nombre (1 à 4), la taille native, un modèle, des LoRA, des références de style, une graine (seed) et les options de
post-traitement gratuites. L'estimation se met à jour pendant la saisie ; **Ctrl/⌘ + Entrée** lance la tâche. Les
résultats apparaissent à droite au fur et à mesure. Quand le prix d'un modèle est inconnu, Sprixy demande le maximum
que vous acceptez de payer avant de lancer la tâche ; ce montant compte dans vos budgets.

Les **personnages** ont des réglages guidés : une hauteur en pixels (32, 48, 64 ou personnalisée : le personnage est
dessiné exactement à cette hauteur et le canevas s'agrandit pour le contenir), l'angle de caméra en vue de dessus et
en vue 3/4 (au-dessus 90°, haut 60°, 3/4 45°, bas 30°), les proportions (chibi, stylisées, réalistes) et la
perspective. Leurs valeurs par défaut se trouvent dans la direction artistique du projet, pour que tous les
personnages d'un jeu s'accordent.

Les **préréglages** enregistrent les réglages en cours (type, modèle, nombre, taille, LoRA, références,
post-traitement, réglages de personnage) sous un nom dans le projet : chargez-en un en haut du formulaire, mettez-le à
jour ou supprimez-le. Les mêmes préréglages se lancent depuis l'API (`POST /api/v1/presets/:id/run`) et le MCP
(`sprixy_run_preset`, ou `presetId` sur `sprixy_generate_asset`).

**Models** (barre latérale) ajoute n'importe quel modèle du catalogue de fal.ai ou de Replicate : cherchez-le ou
collez son identifiant, et Sprixy lit son schéma pour savoir ce qu'il sait faire. Voir
[Fournisseurs](providers.md#any-fal-ai-model). Les workflows d'un ComfyUI auto-hébergé, importés par un administrateur,
apparaissent aussi comme modèles.

![L'écran Generate](../assets/generate.jpg)

## La bibliothèque

La bibliothèque (**Library**) liste les assets du projet avec leur type, leur taille, leurs images, leurs tags et leur
date ; cliquez sur l'un d'eux pour le voir dans l'inspecteur (aperçu, prompt, modèle, palette, tags) et double-cliquez
pour l'ouvrir. Filtrez par type, collection, tag ou favoris, basculez entre liste et grille, et cochez plusieurs assets
pour des actions groupées : ajouter un tag, mettre en favori, déplacer vers une collection, appliquer une palette ou
une chaîne de traitement, créer une animation, exporter en ZIP, supprimer.

**Import** (Importer) fait entrer des images existantes, éventuellement converties gratuitement en vrai pixel art.
**Draw** (Dessiner) ouvre l'éditeur sur un sprite vierge.

## Un asset

La page d'un asset affiche le sprite à n'importe quel zoom sur un damier, un fond sombre ou clair, sa source IA, ses
variantes et tout ce qui en dérive. Le panneau de droite comporte cinq onglets :

| Onglet | Ce qu'il fait |
| --- | --- |
| **Info** | Nom, tags, type, modèle, graine, coût, palette et prompt exact |
| **AI** | Variant (variante), Directions (4 ou 8, vues ouest obtenues gratuitement par symétrie), Animate (animer), Cutout (détourer) |
| **Process** | La chaîne de traitement gratuite, prévisualisée en direct, enregistrée sur place ou comme variante |
| **Slice** | Découper une planche de sprites en images (grille ou automatique) et les aligner |
| **Export** | Tous les formats, à n'importe quelle échelle entière |

![Un asset avec sa fiche personnage](../assets/asset.jpg)

## Animer

Quatre méthodes, dans **AI → Animate** :

- **Vidéo** — Wan 2.2 anime le sprite ; les images sont extraites, pixellisées et verrouillées sur sa palette.
  N'importe quelle action : « respiration au repos », « attaque à l'épée »…
- **Planche de sprites** — un modèle d'édition dessine N images d'un coup.
- **[[Fiche personnage|character-sheet]]** — un seul appel renvoie 24 images de 32×48 : marche, attaque et dégâts dans
  quatre directions, plus une animation de marche en boucle par direction.
- **Frames (Pixel Engine)** — un modèle d'animation de pixel art renvoie les images à la taille de pixels du sprite.
  Choisissez une pose d'arrivée pour obtenir les images intermédiaires (keyframes). Voir
  [Fournisseurs](providers.md#pixel-engine).

### Séries d'animations {#animation-series}

**AI → Series** anime un personnage pour plusieurs actions et plusieurs directions à la fois : choisissez des
préréglages (repos, marche, course, attaque, saut, dégâts, mort, ou les vôtres), ajoutez si vous voulez une action
personnalisée, et les directions à animer (les vues créées par **Directions**). Le coût total est affiché avant le
lancement, avec les animations qui partent dans un même lot Pixel Engine (moins cher). Chaque animation est une tâche
à part, suivie sur la page de la série ; **Retry failed** ne relance que celles qui ont échoué. Quand tout est terminé,
toutes les animations sont placées sur un même canevas avec une même ligne de sol, pour pouvoir passer de l'une à
l'autre dans un jeu sans que le sprite saute.

Les préréglages sont modifiables : changez un préréglage intégré (votre version est conservée ; supprimez-la pour
revenir à l'original) ou créez les vôtres, pour tous les projets ou un seul.

### Nouvelle apparence sur des animations existantes {#new-look}

**AI → New look** change la tenue, les couleurs ou la matière d'un sprite ou d'une animation (« armure de plaques
rouge », « en glace ») en gardant chaque pose, chaque frame et le timing. Le modèle d'édition repeint toute la planche
en un seul appel, pour que chaque frame reçoive la même consigne ; Sprixy remet ensuite le masque alpha d'origine (la
silhouette ne peut pas changer) et, avec **Same on every frame**, donne à chaque couleur d'origine une seule nouvelle
couleur partout. Le résultat est un **aperçu** : comparez avant et après, voyez à quel point le modèle s'est écarté
(peinture hors silhouette, trous, cohérence des couleurs), puis gardez-le comme variante (**Keep**) ou jetez-le
(**Discard**). Les demandes qui changent la forme (ailes, queue, arme plus grande, nouvel objet) sont refusées avant
toute dépense.

## Retoucher les pixels

L'éditeur propose les outils crayon, gomme, remplissage, ligne, rectangle, sélection, déplacement, pipette et miroir,
des calques avec opacité, des images avec pelure d'oignon et durée, la palette du projet et un historique d'annulation.
Sélectionnez une zone et utilisez **AI edit** (retouche IA) pour la repeindre à partir d'un prompt : les pixels hors de
la sélection ne changent jamais.

![L'éditeur de pixels](../assets/editor.jpg)

## Tilesets {#tilesets}

Dans la bibliothèque, **Tileset** construit un tileset à partir de deux textures (par exemple herbe et terre),
gratuitement et de façon déterministe. Cinq types :

| Type | Tuiles | Usage |
| --- | --- | --- |
| Wang 16 | 16 tuiles de coins | Le jeu de terrains standard (Godot *Match Corners*, wangset de coins Tiled) |
| Dual grid | les mêmes 16 pièces | On peint les cellules du monde, les tuiles d'affichage se posent sur leurs coins ; l'export Godot ajoute `dual_grid.gd` |
| Blob 47 | 47 tuiles (coins et côtés) | Cartes vues de dessus avec tous les contours (Godot *Match Corners and Sides*, wangset mixte Tiled) |
| Plateforme | 47 tuiles | Vue de côté : le sol (texture du bas) sur de l'air transparent, avec une surface (texture du haut) sur les dessus libres |
| Isométrique | 16 tuiles de coins en losanges 2:1 | Cartes isométriques (forme de tuile isométrique de Godot) |

Les bords se raccordent toujours : le bruit de la transition s'annule sur les bords des tuiles. L'**aperçu peignable**
sous la planche permet de peindre le terrain sur une grille (clic : terrain du haut, clic droit : terrain du bas) et
montre les tuiles placées avec les mêmes règles de voisinage que les moteurs, si bien qu'une couture ou un mauvais coin
se voient avant l'export. L'export Godot inclut un TileSet avec terrains ; les exports Phaser et ZIP, un tileset Tiled
(`.tsx`) avec un wangset (sauf pour les jeux isométriques, dont Sprixy ne peut pas vérifier les coins dans Tiled : le
tileset déclare la grille isométrique et vous réglez les terrains dans Tiled).

## Kits d'interface {#ui-kits}

L'onglet **UI kits** d'un projet transforme une description en kit d'interface pour un jeu, en cinq étapes :

1. **Description** — à quoi sert l'interface et son style (« menu principal et inventaire de RPG fantastique, bois
   sculpté »).
2. **Maquettes** — des écrans de jeu complets parmi lesquels choisir (autant que vous voulez). Vous avez déjà une
   planche de composants ? Partez-en directement, gratuitement.
3. **Composants** — un modèle d'édition dessine les composants de la maquette choisie (boutons dans leurs états
   normal, survol, pressé et désactivé, panneaux, barres, icônes…) isolés sur une planche, verrouillés sur les
   couleurs de la maquette.
4. **Revue** — Sprixy découpe la planche en parties (chaque zone opaque connexe), devine le groupe de chaque partie,
   les états des boutons et les bords 9-slice. Cliquez sur une partie pour modifier son nom, son groupe, son état, son
   rectangle et ses bords (avec un aperçu étiré), faites-la glisser pour la déplacer, dessinez-en de nouvelles,
   supprimez les mauvaises.
5. **Export** — **PNG + JSON** (planche, un PNG par partie, manifeste), **Godot** (un `StyleBoxTexture` par partie
   avec ses marges 9-slice et un `Theme` pour les états des boutons et le panneau), **Unity** (sprites avec leurs
   bords, pour une Image de type *Sliced*) ou **GameMaker** (un sprite par partie, les états d'un bouton comme images
   d'un même sprite, et les guides Nine Slice à régler dans le README).

## Exporter

| Format | Contenu |
| --- | --- |
| PNG, GIF, WebP | Une image (animée si l'asset a plusieurs images) |
| Planche de sprites | PNG compacté + atlas JSON |
| Godot 4 | PNG, `.import`, SpriteFrames ou TileSet `.tres` avec terrains |
| Unity | PNG + `.meta` avec filtrage Point et rectangles de sprites |
| Phaser | Atlas, JSON d'animations, extrait de code de chargement, `.tsx` Tiled pour les tuiles |
| Aseprite | `.aseprite` avec calques et images |
| GameMaker | Image en bande `spr_<nom>_stripN.png` (GameMaker la découpe en N images quand vous la glissez dans l'IDE), ou un PNG de tile set avec une première case vide ; un README donne la vitesse d'animation, l'origine et les voisins des tuiles pour les auto tiles |
| ZIP | Tout, avec les images individuelles |

Plusieurs assets peuvent être exportés d'un coup depuis la bibliothèque.

Vous avez retouché un PNG exporté dans un autre éditeur ? Réimportez-le sur l'asset (à la même taille, les images
sont conservées) depuis Claude Code avec les [outils MCP](mcp.md#fichiers-locaux-avec-un-serveur-distant), ou par un
[lien d'envoi](api.md#upload-links).
