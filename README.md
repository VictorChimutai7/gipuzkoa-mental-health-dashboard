# Gipuzkoa Mental Health Services Dashboard

Web application for browsing, mapping, and managing mental health services in Gipuzkoa. The Flask backend reads from a local MySQL database named `glocal_db2`.

## Requirements

- Python 3.7+
- MySQL 8+ with database `glocal_db2` populated
- Packages in `requirements.txt`

```bash
pip install -r requirements.txt
```

## Run

```bash
python3 run.py
```

Open the dashboard at http://localhost:5001/app/

`http://localhost:5001/` is the API catalog only, not the UI.

## Sign in

| Role    | Username | Password    |
|---------|----------|-------------|
| Admin   | admin    | admin123    |
| Manager | manager  | manager123  |

You can also continue as Public without an account.

## Project files

| File | Purpose |
|------|---------|
| `run.py` | Starts the Flask server on port 5001 |
| `api.py` | API, auth, and static file serving |
| `index.html`, `dashboard.js`, `styles.css` | Main dashboard |
| `data-entry.html`, `data-entry.js`, `data-entry.css` | Add/edit services |
| `map.html` | Map view |
| `csm_coordinates.json` | CSM map coordinates |
| `Gipuzkoa_Martina.*` | Catchment-area shapefile for the map |
| `frontpage.jpg` | Login background |
