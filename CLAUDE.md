# Regole del progetto

## Struttura
- L'app vive solo su GitHub, senza server: pagine statiche su GitHub Pages (radice del repository, branch `main`, con `.nojekyll`), archivio e storico nei repository dell'utente tramite l'API di GitHub. È la versione «solo GitHub» di Yanez86/qr-targhe (versione per NAS).
- `archivio.json` nella radice lo scrive solo l'app (copia pubblica dell'archivio per chi scansiona): non modificarlo, non cancellarlo e non aggiungerne uno di prova.
- Mai nel repository dati in chiaro, `db.json`, token o archivi di prova: l'archivio completo sta nel repository privato dei dati, lo storico nelle sue issue.
- Il formato di `db.json` resta compatibile con la versione per NAS (si carica in entrambe): cambiarlo in modo incompatibile è una versione MAGGIORE.
- Per provare senza GitHub: `node sviluppo/simulatore.mjs` (simula Pages e l'API). Se l'app usa una chiamata nuova all'API di GitHub, aggiungila anche al simulatore.

## Versione e changelog (a ogni modifica pubblicata)
- Aumenta la versione `MAGGIORE.MINORE.CORREZIONE`: CORREZIONE per un errore corretto, MINORE per una funzione nuova, MAGGIORE se cambia il formato dei dati o il modo di installare l'app in modo incompatibile.
- Scrivila in due posti: `index.html` (`app.js?v=` e `style.css?v=`) e `sw.js` (`ASSET_V`). L'app la legge da `app.js?v=`.
- Aggiungi in cima a `CHANGELOG.md` la sezione `## X.Y.Z — AAAA-MM-GG`.
- Il changelog deve essere **molto sintetico**: al massimo 3 voci, una riga ciascuna, parole per chi usa l'app, niente dettagli tecnici.
