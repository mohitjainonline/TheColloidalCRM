# Your database: where your data is kept

By default One keeps each app's data for you, in a private database on our server, separate from every other business. If you prefer, an app can keep its data in **your own** database (PostgreSQL, MySQL 8, SQL Server or MongoDB) or in a **Google Sheet** in your Google Drive. You can choose per app, and move later.

## The choices

| Where | Good for | Set up |
|---|---|---|
| **Our hosted database** (default) | most businesses: nothing to run, backed up daily | nothing |
| **Your own PostgreSQL** | you already run Postgres, or your IT team wants the data in-house | App Store → the app → **Database** |
| **Your own MySQL 8** | you already run MySQL | App Store → the app → **Database** |
| **Your own SQL Server** (2019 or newer, or Azure SQL) | your business already runs on Microsoft SQL Server | App Store → the app → **Database** |
| **Your own MongoDB** (MongoDB Atlas, or your own replica set) | you already use MongoDB | App Store → the app → **Database** |
| **A Google Sheet** | very small shops that want to see their data in a spreadsheet | App Store → the app → **Database** → **Connect Google Sheet** ([guide](google-sheets.md)) |

<!-- team -->
## For the One team: Customers and Products (N2)

Customers and Products are their own apps (N2 steps 2 and 3). Their **Database** button works only for a business whose customers and products already live in those apps: new businesses once core runs with `MASTER_DATA_IN_NEW=app`, older ones after the move (step 4). Until then the button answers "uses your workspace database". When that is live for everyone, add Customers and Products to the list of apps above (and to google-sheets.md).
<!-- /team -->

## Connect your own database to an app

1. Create an **empty** database and a user that can **create tables** in it. The app sets up its own tables (their names start with the app's short prefix, for example `inv_` for Inventory).
2. If your database has a firewall that only lets in known addresses, write to us and we will tell you which address to allow.
3. In One, open the **App Store**, find the app and press **Database**. Choose **PostgreSQL**, **MySQL 8**, **SQL Server** or **MongoDB**, then enter the host, port, database name, user and password.
   - **SQL Server / Azure SQL**: port 1433, a SQL login (not a Windows account) that may create tables in that database.
   - **MongoDB Atlas**: as Host paste `mongodb+srv://cluster0.xxxx.mongodb.net` (Atlas → Connect, without the user name and password), and a database user of the cluster. **Your own MongoDB**: `db1.example.com` (or several: `db1.example.com:27017,db2.example.com:27017`). It must run as a **replica set** — One keeps every change in a transaction, and MongoDB offers transactions only on a replica set. Every Atlas cluster is one (also the free one); a single server of your own can become a one-member replica set (start it with `--replSet rs0`, then run `rs.initiate()` once).
4. **TLS**: keep **verify certificate** when your database has a proper certificate (all cloud databases do). Choose **require (self-signed ok)** only for a server with its own self-signed certificate; the connection is still encrypted.
5. Press **Test connection**. When it says **Works**, press **Use this database**.

From then on the app keeps your data there. Your password is stored encrypted and is never shown again.

### What we check

- The host must be a public internet address and the port 1024 or higher. Addresses inside private networks are refused.
- The connection must be encrypted (TLS).
- MySQL must be version 8 or newer; SQL Server 2019 or newer (or Azure SQL); MongoDB 5 or newer, on a replica set (a single MongoDB server is refused with an explanation).
- The user must be allowed to create tables.

When something fails you get a short reason: host not allowed, could not reach the database, secure connection failed, user name or password rejected, the database does not exist, or (MongoDB) not a replica set.

## Move an app's data

To move an app to another database (from our hosted database, from a Google Sheet, or from one of your databases to another):

1. Create a new, **empty** PostgreSQL, MySQL 8, SQL Server or MongoDB database, as above.
2. App Store → the app → **Database** → **Move data…**. Enter the new database and press **Start move**.
3. The app copies every record, then checks each table on both sides (the number of rows and a checksum of every value). Only when everything matches does the app switch to the new database.

While it copies (usually seconds, a few minutes for a big shop), that app pauses for your workspace; everything else keeps working. If anything does not match, nothing is switched and the app carries on where it was. **Your old data is never deleted by a move.** A move into a database that already has this app's data is refused.

## One place for the whole workspace

**Settings → Your database** chooses one place for **all** your apps at once: One's hosted database (the default), your own PostgreSQL, MySQL 8, SQL Server, MongoDB, or a Google Sheet. If your apps already keep data with One, choose MySQL 8, SQL Server or MongoDB and press **Move everything**: every app copies its data into the new database and checks every table; only when all of them match does your workspace switch, in one step. If anything fails, nothing switches. The copy with One is kept.

You can also move everything **from** one of your databases to another (for example from PostgreSQL to MySQL), and **into PostgreSQL** with the same button. If your workspace is older and your customers and products are still kept the old way, **Move everything** first moves them into the Customers and Products apps (and checks them), then everything else, in the same click. If anything fails, everything stays as it was.

### Move back to One

**Settings → Your database → Move back to One** copies everything from your own database (PostgreSQL, MySQL, SQL Server, MongoDB or Google Sheet) into a new database kept by One, checks every table, and only then switches your workspace, in one step. If anything fails, nothing switches and your workspace keeps using your database. Your own database is left as it is: we never delete anything in it.

**Disconnect** without moving back makes your apps start empty in One's database (your data stays in your own database). The Disconnect button therefore first asks whether you want to move back to One.

An app that cannot work on the place you chose keeps its data in One's hosted database; **Settings → Where my data is kept** shows each app's place. Your login, subscription and keys always stay with One.

## Go back

App Store → the app → **Database** → **Use workspace database**. The app goes back to the default. Records in your own database stay there; they are not copied back. To take them along, use **Move data** instead.

## Get all your data

**Settings → Where my data is kept → Export everything** downloads everything our hosted database keeps for your workspace, as JSON lines (gzip). Data in your own database or Google Sheet is already yours to read.

## If your database is down

If an app cannot reach your database, it says so plainly instead of guessing. Messages from WhatsApp and payment updates from Razorpay that arrive meanwhile are not lost: One keeps them encrypted for up to 72 hours and hands them to the app, in order, as soon as your database is back. If it is down for longer than that, you see a notification in the bell.
