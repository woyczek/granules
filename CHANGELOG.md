# Changelog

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
