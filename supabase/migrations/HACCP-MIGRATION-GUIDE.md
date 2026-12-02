# Migrations HACCP 62–64

## Application

Les migrations 62 à 64 sont additives : les deux premières ajoutent des champs et un historique, la dernière crée la table de liaison entre plans HACCP et audits. Elles ne suppriment ni ne renomment les données HACCP existantes.

Depuis la racine du dépôt, vérifier la cible puis appliquer les migrations locales :

```sh
supabase migration list --local --workdir backend
supabase migration up --local --workdir backend
```

Le parcours a été vérifié sur la base Supabase locale existante; les tests d’intégration HACCP et audits ont ensuite exercé la lecture des données historiques ainsi que les nouveaux liens. Ne pas cibler une base distante sans validation explicite de l’environnement.

## Retour arrière

En cas de régression applicative, redéployer la version précédente du code et **conserver le schéma**. Les anciennes versions ignorent ces colonnes et tables additives; cette stratégie ne perd aucune donnée saisie depuis la migration.

Ne pas supprimer les tables ou colonnes ajoutées dans le cadre d’un retour applicatif. La suppression de la table des liens ferait perdre les associations audit–plan créées après déploiement. Toute suppression de schéma nécessiterait une décision distincte, une sauvegarde vérifiée et une procédure de restauration des données.
