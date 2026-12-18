# QR Targhe — versione GitHub

App web installabile sul telefono (PWA) per gestire **targa, codice carta e PIN**, che vive **solo su GitHub**: niente NAS, server, Docker o dominio.

1. in **Gestione** inserisci le targhe con codice carta e PIN;
2. per ogni targa l'app crea un **QR code univoco** da stampare;
3. chi **fotografa il QR** vede codice carta e PIN, dopo aver inserito un **codice di accesso**;
4. ogni lettura viene registrata nello **storico degli accessi**: data e ora, targa, codice usato, telefono.

Ha le stesse funzioni della versione per NAS ([qr-targhe](https://github.com/Yanez86/qr-targhe)) e lo stesso archivio: si passa dall'una all'altra caricando il file `db.json`. Versione attuale e novità: [CHANGELOG.md](CHANGELOG.md).

---

## Come funziona

Servono due repository GitHub:

| Repository | Visibilità | Contiene |
|---|---|---|
| **dell'app** (questo, es. `qrha`) | pubblico | l'app, pubblicata con **GitHub Pages**, e `archivio.json`: la sola parte cifrata che serve a chi scansiona |
| **dei dati** (es. `qrha-dati`) | **privato** | `db.json`, l'archivio completo cifrato con tutte le sue versioni, e lo **storico degli accessi** nelle issue |

- **L'archivio è cifrato** come nella versione per NAS: ogni voce si apre solo con il segreto del suo QR (più un codice di accesso, se attivi); l'elenco completo solo con la password amministratore, che GitHub non conosce.
- **Lettura di un QR**: il telefono scarica `archivio.json`, apre la voce con il segreto del QR e il codice di accesso, **registra la lettura** e solo dopo mostra targa, codice carta e PIN. Se la registrazione non riesce, il PIN non viene mostrato.
- **Storico**: ogni lettura è un commento, cifrato, nella issue del mese («Accessi 2026-12») del repository dei dati. Il telefono scrive con un **token dedicato**, che può solo scrivere le issue; la lettura è cifrata con una chiave che solo la Gestione possiede, quindi chi scrive non può rileggere lo storico.
- **Gestione**: l'app salva con un **token di gestione** salvato solo sul dispositivo. Ogni salvataggio è un commit: GitHub conserva tutte le versioni.

---

## Differenze rispetto alla versione per NAS

Senza un server alcune protezioni cambiano. In breve:

| | NAS | GitHub |
|---|---|---|
| Archivio per chi scansiona | sul NAS, non scaricabile | pubblico (`archivio.json`), cifrato |
| Limite ai tentativi | sul server, per rete e per QR | solo sul telefono; la protezione sono i codici lunghi (almeno 10 caratteri, quelli generati 12) |
| Storico | registrato dal server, inaggirabile | registrato dall'app: chi ha un codice valido, una foto del QR e competenze tecniche può decifrare il PIN da solo senza lasciare traccia |
| Rete e paese nello storico | sì (da Cloudflare) | no: data e ora di GitHub, targa, esito, codice, telefono |
| Revoca di un codice | immediata e definitiva | immediata nell'app; le versioni precedenti di `archivio.json` restano nella cronologia pubblica, quindi chi ha il codice revocato e una foto del QR potrebbe ricavare i PIN di allora: **se non ti fidi, cambia anche i PIN** |
| Modifiche | visibili subito | subito sui telefoni che raggiungono l'API di GitHub (60 letture l'ora per rete), altrimenti entro qualche minuto (GitHub Pages) |

Il token dello storico, cifrato nell'archivio pubblico, è alla portata di chi ha la foto di un QR e sa estrarlo: non può leggere l'archivio né lo storico, ma potrebbe scrivere o cancellare commenti nelle issue del repository dei dati. Se succede, crea un token nuovo e sostituiscilo (Impostazioni → Storico accessi).

---

## Installazione

Serve solo un **account GitHub** (va bene quello gratuito).

### 1. Repository dell'app e GitHub Pages
Il repository dell'app è questo (o una sua copia: pulsante **Fork**). Deve essere **pubblico**: con l'account gratuito GitHub Pages funziona solo così.

1. Nel repository apri **Settings → Pages**.
2. In *Build and deployment* scegli **Source: Deploy from a branch**, branch **main**, cartella **/ (root)**, e premi **Save**.
3. Dopo un paio di minuti l'app è su `https://utente.github.io/qrha/` (al posto di `utente` e `qrha` il tuo nome utente e il nome del repository).

### 2. Repository dei dati (privato)
Apri <https://github.com/new>, chiamalo ad esempio `qrha-dati`, scegli **Private** e premi **Create repository**. Va bene vuoto. Le issue sono attive in ogni repository nuovo: non disattivarle.

### 3. Token di gestione
1. Apri <https://github.com/settings/personal-access-tokens/new> (token **Fine-grained**).
2. *Token name*: ad esempio `QR Targhe gestione`; *Expiration*: la più lunga che ti serve.
3. *Repository access*: **Only select repositories** → il repository dell'app **e** quello dei dati.
4. *Permissions → Repository permissions*: **Contents: Read and write** e **Issues: Read and write**.
5. **Generate token** e copia il token (inizia con `github_pat_`): GitHub lo mostra una volta sola.

Conservalo in un posto sicuro: chi ha questo token può modificare l'app e l'archivio (ma senza password amministratore non legge le targhe).

### 4. Primo accesso
Apri **`https://utente.github.io/qrha/#admin`**, incolla il token di gestione, controlla i nomi dei due repository (sono già compilati) e premi **Collega**. Poi:
- **crea un archivio nuovo**, scegliendo la password amministratore, oppure
- **carica un archivio esistente** (un `db.json`, ad esempio dal NAS: vedi [Passare dal NAS a GitHub](#passare-dal-nas-a-github)).

La voce **Gestione** compare nel menu solo sui dispositivi collegati: chi scansiona i QR vede solo la lettura del PIN.

### 5. Storico degli accessi
1. Crea un **secondo token** Fine-grained, diverso da quello di gestione, ad esempio `QR Targhe storico`: *Repository access* → **solo il repository dei dati**; *Permissions* → **solo Issues: Read and write**. Come scadenza scegli la più lunga possibile (anche *No expiration*, se GitHub la propone).
2. In Gestione apri **Impostazioni → Storico accessi → Imposta lo storico**, incolla il token, scrivi la data di scadenza e premi **Salva**.

L'app controlla che il token possa scrivere le issue e che **non** possa leggere l'archivio, altrimenti lo rifiuta. Un mese prima della scadenza mostra un avviso in Gestione: **con il token scaduto nessuno può leggere i PIN** finché non ne inserisci uno nuovo.

### Indirizzo personalizzato (facoltativo)
Al posto di `utente.github.io/qrha` puoi usare un tuo dominio, ad esempio `qr.tuodominio.it`: in **Settings → Pages → Custom domain** scrivi l'indirizzo e, presso chi gestisce il DNS, crea un record **CNAME** `qr` → `utente.github.io` (su Cloudflare con la nuvola grigia, *DNS only*). Quando GitHub ha verificato il dominio, attiva **Enforce HTTPS**. Le etichette già stampate con l'indirizzo `github.io` continuano a funzionare: GitHub le reindirizza. Sui dispositivi di gestione, all'indirizzo nuovo, va inserito di nuovo il token.

---

## Passare dal NAS a GitHub

1. Sul NAS, in Gestione → **Accessi**, premi **Esporta CSV**: lo storico del NAS non passa a GitHub.
2. Copia dal NAS il file **`dati/db.json`** (cartella dell'installazione).
3. Segui l'[installazione](#installazione) fino al punto 4 e scegli **Carica un archivio esistente**: password amministratore, codici di accesso e targhe restano gli stessi.
4. **Etichette già stampate**: contengono l'indirizzo del NAS (es. `https://qr.tuodominio.it/`). Per non ristamparle usa lo stesso indirizzo come [indirizzo personalizzato](#indirizzo-personalizzato-facoltativo): prima togli quell'indirizzo dal tunnel Cloudflare (Public Hostname), poi crea il record CNAME verso GitHub. In alternativa ristampa le etichette.
5. Attiva lo [storico](#5-storico-degli-accessi). I codici di accesso più corti di 10 caratteri funzionano ancora, ma l'app ti chiede di sostituirli con codici generati.
6. Quando tutto funziona, spegni l'app sul NAS (`docker compose down` nella sua cartella).

Il `db.json` scaricato da questa versione (Impostazioni → Backup) si carica anche sul NAS.

---

## Uso quotidiano

### Targhe
- **+ Aggiungi**: targa, codice carta (facoltativo), PIN (o «Genera»), nota facoltativa.
- **Importa**: righe `TARGA;CODICE CARTA;PIN;NOTA`, oppure solo `TARGA;PIN`; con una riga di intestazione (*Targa, Codice carta, PIN, Nota*) le colonne possono essere in qualsiasi ordine.
- **Modifica** cambia codice carta o PIN: il QR già stampato resta valido. **Rigenera QR** invalida l'etichetta vecchia (es. persa). **Elimina** rimuove la targa.

### Stampare i QR
Dal pulsante **QR** di una targa (stampa, PNG, condivisione, prova) oppure con **Stampa QR** per le targhe selezionate o tutte: foglio A4 di etichette in 4 dimensioni, con la targa sotto il QR.

### Leggere un PIN
- Con la **fotocamera del telefono** inquadra il QR e apri il link, oppure usa **Scansiona** / **Fotografa il QR** dall'app.
- Se sono attivi i codici di accesso, il codice viene chiesto **a ogni lettura**.
- **Serve la connessione**: ogni lettura viene registrata.
- Appena aperta la pagina, il codice del QR sparisce dall'indirizzo (diventa `…/#lettura`): ricaricando la pagina bisogna inquadrare di nuovo il QR.
- Dopo 10 tentativi falliti in 15 minuti (codici errati o QR inesistenti) le letture **da quel telefono** vengono sospese per qualche minuto.

### Codici di accesso
Impostazioni → **Codici di accesso → Gestisci codici**: uno per riga, da 10 a 32 lettere o cifre (i trattini non contano), con una nota dopo «;» (es. `K7QM-4XPA-RT9Z;Mario Rossi`) per sapere a chi l'hai dato. Usa **Genera codice**: l'archivio per chi scansiona è pubblico e un codice inventato si può indovinare provando. Ogni codice apre tutti i QR. **Revoca** lo disattiva; revocando anche l'ultimo, nessuno può più leggere i PIN finché non ne aggiungi uno. Per rendere il PIN visibile a chiunque scansioni, senza codice, usa **Disattiva i codici**.

### Storico accessi
Gestione → **Accessi**. Per ogni lettura:
- **data e ora** (di GitHub);
- **targa**;
- **esito**: PIN mostrato o codice errato (i QR inesistenti non si possono registrare);
- **codice usato**, con la sua nota;
- **telefono**: modello (quando il browser lo rende disponibile, come Chrome su Android), sistema, browser e un identificativo casuale del dispositivo. Numero di telefono e IMEI non sono accessibili a una pagina web.

Si può cercare, filtrare per esito ed **esportare in CSV**. Le letture vengono conservate per il numero di giorni scelto nelle impostazioni dello storico (predefinito 365): quelle più vecchie le elimina l'app quando apri lo storico. Una riga «Non leggibile» è un commento che l'app non riesce a decifrare: non scritto dall'app, oppure modificato.

**Privacy:** lo storico registra chi legge i PIN e quando. Va comunicato a chi usa l'app, con l'informativa privacy (in Italia vale anche l'art. 4 dello Statuto dei lavoratori).

### Impostazioni
Repository collegati e indirizzo usato nei QR, cambio di token e password amministratore, codici di accesso, storico accessi, **backup** (CSV in chiaro e archivio cifrato `db.json`), versione con le **Novità**, **Esci** (cancella token e password da quel dispositivo).

---

## Sicurezza

| Chi ha… | …può |
|---|---|
| solo l'indirizzo dell'app | scaricare l'archivio pubblico cifrato: senza un QR valido non ottiene nessun PIN |
| un'etichetta QR | con un codice di accesso valido, vedere codice carta e PIN **di quella targa**; le letture dall'app sono registrate |
| il token dello storico | scrivere commenti nelle issue del repository dei dati: niente archivio, niente storico in chiaro |
| il token di gestione | modificare l'app e l'archivio, ma **non** leggere le targhe né lo storico senza la password amministratore |
| token di gestione **e** password amministratore | gestire tutto |

- **Cifratura**: AES-256-GCM. Ogni voce si apre con il segreto del suo QR, più la chiave dei codici di accesso se attivi; l'elenco completo si apre con la password amministratore (PBKDF2-SHA256, 600.000 iterazioni), così come ogni codice di accesso. Lo storico è cifrato con una chiave pubblica (ECDH P-256) la cui chiave privata è nell'elenco amministratore.
- **Repository dei dati privato**: l'elenco completo (con i segreti dei QR, i PIN e i codici) non è mai pubblico, quindi la password amministratore non si può provare fuori da GitHub. L'app rifiuta un repository dei dati pubblico.
- **Token**: tienili solo sui dispositivi di gestione e crea quello dello storico con il solo permesso *Issues*. Se un dispositivo viene perso, revoca il token di gestione da <https://github.com/settings/personal-access-tokens> e creane uno nuovo.
- **Password amministratore**: conservala in un posto sicuro. Senza, l'archivio non si recupera.

---

## Dati e backup

| Dove | Cosa |
|---|---|
| repository dei dati → `db.json` | archivio completo cifrato; ogni salvataggio è un commit, quindi GitHub conserva tutte le versioni (Impostazioni → «versioni dell'archivio») |
| repository dei dati → issue «Accessi AAAA-MM» | storico degli accessi, una lettura per commento, cifrata |
| repository dell'app → `archivio.json` | copia per chi scansiona, ricreata dall'app a ogni salvataggio: non modificarla a mano |

Per **tornare a una versione precedente**: in GitHub apri la cronologia di `db.json` nel repository dei dati, scegli la versione, aprila e scaricala (*Download raw file*). Poi elimina `db.json` dal repository dei dati (pulsante «…» → *Delete file*) e in Gestione usa **Carica un archivio esistente** con il file scaricato. La copia per chi scansiona si aggiorna da sola.

Per un backup fuori da GitHub: Impostazioni → **Esporta CSV** (in chiaro) e **Scarica archivio cifrato**.

## Aggiornare l'app

Le versioni nuove arrivano nel branch `main` di questo repository e GitHub Pages le pubblica da solo in un paio di minuti; i telefoni le ricevono alla prima apertura. Se usi una copia (fork), premi **Sync fork** nella sua pagina. Archivio e storico non vengono toccati.

## Prova sul computer

Senza account GitHub, con Node.js 20 o successivo, dalla cartella del progetto:

```bash
node sviluppo/simulatore.mjs
```

Poi apri <http://localhost:8765/#admin>: il simulatore fa le veci di GitHub Pages e dell'API di GitHub, con il token di gestione `prova-gestione` e quello dello storico `prova-storico`. I dati si perdono alla chiusura (per conservarli: `--dati prova.json`). Non stampare le etichette create così: puntano a `localhost`.

## Licenza

QR Targhe è software libero, distribuito con licenza **GNU General Public License versione 3 o successive** (GPL-3.0-or-later): puoi usarlo, studiarlo, modificarlo e ridistribuirlo, a condizione che anche le versioni modificate che distribuisci restino sotto la stessa licenza e con il codice sorgente disponibile. Il testo completo è nel file [LICENSE](LICENSE).

Copyright (C) 2026 Yanez86.

I componenti di terze parti mantengono le loro licenze, compatibili con la GPL v3: [qrcode-generator](lib/README.md) (MIT), [jsQR](lib/README.md) (Apache-2.0) e il carattere [Inter](fonts/Inter.LICENSE) (SIL Open Font License 1.1).

## Struttura del progetto

```
index.html, app.js         app web (lettura, scanner, gestione, storico) e collegamento a GitHub
style.css, sw.js           grafica (anche per la stampa delle etichette), service worker
manifest.webmanifest       dati per l'installazione come app
.nojekyll                  GitHub Pages pubblica i file così come sono
icons/, lib/, fonts/       icone, librerie QR (vedi lib/README.md), carattere Inter (licenza OFL)
sviluppo/simulatore.mjs    simulatore di GitHub per provare l'app sul computer
CHANGELOG.md, LICENSE      novità, licenza
archivio.json              copia per chi scansiona: la scrive l'app (compare dopo il primo salvataggio)
```
