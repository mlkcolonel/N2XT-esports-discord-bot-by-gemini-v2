# N2XT Discord Bot (Pro)

Bot Discord complet avec dashboard web, système de tickets par catégories, panneau Staff Duty (Off Duty / Reset Roles), logs complets, annonces, DM / DM All et connexion vocale 24/7.

## Commandes Slash
- `/ticket-panel` — Publie le panneau de tickets (filtre strictement les salons texte pour `channel` et **uniquement les catégories** pour `open_category` et `closed_category`).
- `/staff-duty-panel` — Crée le panneau Staff Duty (jusqu'à 10 rôles, bannière persistante, salon de reçu optionnel, footer personnalisé).
- `/setlogs` — Définit le salon de logs (salons texte/annonces uniquement).
- `/embed` / `/say` — Envoie un embed ou un message texte.
- `/dm` / `/dmall` — Envoie un DM à un membre ou à tout le serveur / un rôle.
- `/join` / `/leave` — Rejoint un salon vocal 24/7 ou le quitte.

## Configuration Discord Developer Portal
1. **Bot** : copier `TOKEN` et activer **Server Members Intent** et **Message Content Intent**.
2. **General Information** : copier `Application ID` dans `CLIENT_ID`.
3. **OAuth2** : copier `Client Secret` dans `CLIENT_SECRET` et ajouter le Redirect :
   `https://votre-app.onrender.com/callback`
4. **Invitation** : scopes `bot applications.commands` avec permissions :
   `View Channels`, `Send Messages`, `Embed Links`, `Attach Files`, `Read Message History`, `Manage Roles`, `Manage Channels`, `Manage Messages`, `Connect`, `Speak`.
   *(Pour que le bot voie et gère les salons privés, vérifiez que son rôle a bien la permission **Voir les salons** sur toutes les catégories concernées.)*

## Mise à jour instantanée des commandes Slash
Ajoutez l'ID de votre serveur dans la variable d'environnement `GUILD_ID` sur Render pour que les modifications des options (catégories, filtres de salons) s'appliquent **instantanément** au redémarrage.
Si vous voyez les commandes en double après avoir ajouté `GUILD_ID`, activez temporairement `CLEAR_GLOBAL_COMMANDS=true`, redéployez une fois, puis remettez `false`.
Pensez aussi à rafraîchir votre client Discord (`Ctrl + R`).

## Bannière des panneaux
Placez votre image `ticket-banner.jpg` dans le dossier `public/` (à côté de `public/index.html`).

## Déploiement sur Render
1. Poussez ce dossier sur GitHub.
2. Render -> **New Web Service** :
   - Build Command : `npm install`
   - Start Command : `npm start`
3. Variables d'environnement : `TOKEN`, `CLIENT_ID`, `MONGODB_URI`, `CLIENT_SECRET`, `DASHBOARD_URL`, `SESSION_SECRET`, `GUILD_ID` (recommandé), `MONGODB_DB` (optionnel).
4. Health check / UptimeRobot : `https://votre-app.onrender.com/health`
