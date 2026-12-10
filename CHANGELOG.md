# Changelog

## 1.9.33 — Icône du feu : animation enfin active en allumé

- Les couches de la flamme portent la classe commune qui déclenche le vacillement ; sans elle, rien ne bougeait.

## 1.9.32 — Vacillement de la flamme renforcé

- Amplitude du vacillement ramenée à celle de la version 1.9.25.

## 1.9.31 — Icône du feu : éco animée sur les couches colorées

- En mode éco, la couche grise reste fixe et seules les couches colorées vacillent.

## 1.9.30 — Icône du feu : retour au dessin d'origine, animation seule

- Retour aux trois icônes d'avant (flamme colorée, teintes grises en éteint et en éco), sans support seul ni réduction de taille.
- Allumé : les trois couches vacillent. Mode éco : seules les couches colorées vacillent, la couche grise reste fixe. Éteint : figé.
- Animation coupée si les animations de l'app ou le réglage système le demandent.

## 1.9.29 — Rotation des données météo

- À chaque mise à jour de l'historique, les jours hors champ (ni chauffés, ni dans la marge de 30 jours) sont retirés du cache, local et GitHub.
- Seules les valeurs journalières sont stockées (environ 60 octets par jour, soit une dizaine de Ko par saison) ; les relevés horaires ne sont pas conservés.

## 1.9.28 — Médiane mensuelle et par période

- Pour un mois ou une période de plusieurs jours, la médiane est calculée sur les valeurs journalières (médiane du jour si connue, sinon moyenne du jour).
- Pour un seul jour passé, la médiane reste absente : elle n'existe que si la journée a été relevée à l'heure.

## 1.9.27 — Température : horaire pour aujourd'hui, par jour pour le passé

- Aujourd'hui : relevés horaires, rafraîchis à chaque mise à jour (médiane, moyenne, min, max).
- La veille et les jours antérieurs : une valeur par jour (moyenne, min, max), stockée une fois et plus jamais refaite.
- Pour le passé, l'archive quotidienne ne donne pas de médiane : elle n'est pas affichée pour ces jours.
- Après mise à jour, les jours passés déjà stockés sont conservés ; seuls les jours manquants sont demandés.

## 1.9.25 — Icône du feu animée

- Allumé : la flamme vacille.
- Mode éco : flamme plus petite et vacillement plus lent.
- Éteint : plus de flamme, seulement le support.
- Désactivée si les animations sont coupées dans les Réglages ou par le système.

## 1.9.24 — Température extérieure en 4e bloc de l'accueil

- La température extérieure devient une quatrième tuile, à droite des compteurs de sacs, avec une icône thermomètre.
- Sans adresse : tiret et libellé « extérieur » ; un appui ouvre les Réglages.

## 1.9.23 — Température extérieure sur la carte Feu

- Affiche la température extérieure instantanée sous l'état du feu, avec une icône thermomètre et un chiffre.
- Masquée tant que l'adresse ou la température ne sont pas disponibles.

## 1.9.22 — Météo sur « Suivi des allumages »

- La température apparaît sur le graphe Suivi des allumages, dans les deux vues : par jour (ou par semaine au-delà d'un mois) et 12 mois.
- Évolution : retrait de la bascule par jour / par mois ; la vue reste mensuelle (médiane et moyenne, min et max).
- La couche se cale sur le rectangle réel du SVG via sa matrice écran.

## 1.9.21 — Météo : par mois / par jour, médiane et moyenne

- Bascule « Par mois » / « Par jour » sous le graphe. Par jour : moyenne, min et max de chaque jour, placés dans leur mois.
- Par mois : médiane et moyenne (traits pleins), min et max (pointillés), quatre nuances de vert.
- Historique étendu à 30 jours de part et d'autre des jours chauffés.
- Correction : la couche se plaçait mal (les SVG n'ont pas d'offsetLeft) ; elle se cale maintenant sur les rectangles réels.

## 1.9.20 — Météo : couche calée sur les 4 vues du graphe

- Température affichée dans les vues Mois, Côte à côte, Superposées et Cumul, sans déformation (couche en pixels, calée sur le SVG).
- Médiane en trait plein, min et max en pointillés.
- Historique étendu à 3 jours éteints de part et d'autre des jours chauffés.
- Compteurs corrigés : les jours déjà en cache ne sont plus comptés « à récupérer » ; le cache n'est réactualisé qu'après 24 h.

## 1.9.19 — Météo : cache local, historique limité aux jours chauffés

- Ne récupère plus l'historique au démarrage ni toutes les 6 h : seulement au choix d'une adresse ou sur « Mettre à jour l'historique ».
- Limite l'historique aux jours où le feu ou les radiateurs étaient allumés, mis en cache localement par poêle.
- Si la synchro GitHub est configurée, copie ce cache dans `meteo/<poêle>.json` ; sans synchro, l'app fonctionne seule.
- Affiche la température extérieure instantanée sous le graphe (une requête légère, cache 15 min, silencieuse en cas d'échec).

## 1.9.18 — Météo extérieure et adresse du poêle

- Permet de rechercher et sélectionner une adresse française avec la Base Adresse Nationale ; ses coordonnées servent à récupérer l’historique météo Open-Meteo par poêle.
- Superpose température moyenne et plage quotidienne min/max au graphe Évolution, dans une couleur violette distincte des radiateurs.
- Ajoute un message de configuration/état visible sous le graphe et actualise le cache du service worker.

Cette entrée récapitule les changements fonctionnels accumulés depuis `main`, sans détailler les commits intermédiaires.
