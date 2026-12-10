"""
Flask API Backend for Mental Health Services Database
Connects to MySQL database glocal_db2
"""

from flask import Flask, jsonify, request, session, redirect, url_for, render_template_string, Response, send_from_directory, abort
from flask_cors import CORS
import mysql.connector
from mysql.connector import Error
import json
from datetime import datetime, timedelta
from werkzeug.security import generate_password_hash, check_password_hash
from functools import wraps
import os
import hashlib
import secrets
import time
try:
    import geopandas as gpd
except ImportError:
    gpd = None
try:
    from shapely.geometry import shape
except ImportError:
    # Fallback if shapely is not available
    shape = None

app = Flask(__name__)

def _parse_bool(value, default=False):
    if value is None:
        return default
    return str(value).strip().lower() in ("1", "true", "yes", "on")

ALLOWED_ORIGINS = [
    origin.strip()
    for origin in os.getenv(
        "FRONTEND_ORIGINS",
        "http://localhost:5500,http://127.0.0.1:5500,http://localhost:5001,http://127.0.0.1:5001,null"
    ).split(",")
    if origin.strip()
]

# Also allow common local-network dev origins without requiring env overrides.
ALLOWED_ORIGINS.extend([
    r"http://localhost(:\d+)?",
    r"http://127\.0\.0\.1(:\d+)?",
    r"http://10\.\d{1,3}\.\d{1,3}\.\d{1,3}(:\d+)?",
    r"http://192\.168\.\d{1,3}\.\d{1,3}(:\d+)?",
    r"http://172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}(:\d+)?",
])

# Enable CORS for frontend, including credentials (cookies) so login sessions work
CORS(
    app,
    supports_credentials=True,
    resources={r"/*": {"origins": ALLOWED_ORIGINS}}
)

# Session configuration
# Use a stable fallback key for local development so session cookies remain valid
# across debug restarts/process reloads. Override with SECRET_KEY in production.
app.config['SECRET_KEY'] = os.getenv('SECRET_KEY', 'dev-local-session-secret-key')
app.config['SESSION_COOKIE_HTTPONLY'] = True
app.config['SESSION_COOKIE_SAMESITE'] = os.getenv('SESSION_COOKIE_SAMESITE', 'Lax')
app.config['SESSION_COOKIE_SECURE'] = _parse_bool(os.getenv('SESSION_COOKIE_SECURE'), default=False)
app.config['PERMANENT_SESSION_LIFETIME'] = timedelta(hours=12)
AUTH_DEBUG_TOKENS = _parse_bool(os.getenv('AUTH_DEBUG_TOKENS'), default=True)

# In-memory auth rate-limit buckets (endpoint+IP)
AUTH_RATE_LIMIT_BUCKETS = {}

# In-memory cache for catchment area polygons (GeoJSON)
CATCHMENT_GEOJSON = None
BASE_DIR = os.path.dirname(os.path.abspath(__file__))

# Database configuration
DB_CONFIG = {
    'host': 'localhost',
    'user': 'root',
    'password': '',  # Update with your MySQL password if needed
    'database': 'glocal_db2',
    'charset': 'utf8mb4',
    'collation': 'utf8mb4_unicode_ci'
}


def init_users_table_and_defaults():
    """
    Ensure the users table exists and that default manager/admin users are present.
    This runs at import time; failures are logged but do not crash the app.
    """
    try:
        conn = get_db_connection()
        if not conn:
            print("Could not initialize users table: database connection failed.")
            return

        cursor = conn.cursor()

        # Create users table if it does not exist
        cursor.execute(
            """
            CREATE TABLE IF NOT EXISTS users (
                id INT AUTO_INCREMENT PRIMARY KEY,
                username VARCHAR(50) UNIQUE NOT NULL,
                email VARCHAR(100),
                password_hash VARCHAR(255) NOT NULL,
                role ENUM('manager','admin') NOT NULL,
                email_verified TINYINT(1) NOT NULL DEFAULT 0,
                email_verified_at DATETIME NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
            """
        )

        # Backward-compatible schema upgrades if users table already exists
        cursor.execute(
            "SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'users' AND column_name = 'email_verified'"
        )
        if (cursor.fetchone() or [0])[0] == 0:
            cursor.execute("ALTER TABLE users ADD COLUMN email_verified TINYINT NOT NULL DEFAULT 0")

        cursor.execute(
            "SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'users' AND column_name = 'email_verified_at'"
        )
        if (cursor.fetchone() or [0])[0] == 0:
            cursor.execute("ALTER TABLE users ADD COLUMN email_verified_at DATETIME NULL")
        cursor.execute(
            "SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'users' AND index_name = 'uq_users_email'"
        )
        if (cursor.fetchone() or [0])[0] == 0:
            cursor.execute("CREATE UNIQUE INDEX uq_users_email ON users(email)")

        # Verification tokens table
        cursor.execute(
            """
            CREATE TABLE IF NOT EXISTS email_verification_tokens (
                id INT AUTO_INCREMENT PRIMARY KEY,
                user_id INT NOT NULL,
                token_hash CHAR(64) NOT NULL,
                expires_at DATETIME NOT NULL,
                used_at DATETIME NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                KEY idx_evt_user (user_id),
                KEY idx_evt_expiry (expires_at),
                UNIQUE KEY uq_evt_token_hash (token_hash),
                CONSTRAINT fk_evt_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
            )
            """
        )

        # Helper to ensure a user exists
        def ensure_user(username, password_plain, role, email=None):
            cursor.execute("SELECT id FROM users WHERE username = %s", (username,))
            row = cursor.fetchone()
            if row:
                return
            pwd_hash = generate_password_hash(password_plain)
            cursor.execute(
                """
                INSERT INTO users (username, email, password_hash, role)
                VALUES (%s, %s, %s, %s)
                """,
                (username, email, pwd_hash, role),
            )

        # Default manager and admin accounts
        ensure_user('manager', 'manager123', 'manager', 'manager@example.com')
        ensure_user('admin', 'admin123', 'admin', 'admin@example.com')

        conn.commit()
        cursor.close()
        conn.close()
        print("Users table initialized and default accounts ensured.")
    except Exception as e:
        # Do not crash the app if user table init fails
        print(f"Error initializing users table/defaults: {e}")


def _get_client_ip():
    forwarded = request.headers.get('X-Forwarded-For')
    if forwarded:
        return forwarded.split(',')[0].strip()
    return request.remote_addr or 'unknown'


def _is_rate_limited(endpoint_key, limit, window_seconds):
    now = time.time()
    client_key = f"{endpoint_key}:{_get_client_ip()}"
    bucket = AUTH_RATE_LIMIT_BUCKETS.get(client_key, [])
    bucket = [ts for ts in bucket if now - ts < window_seconds]
    if len(bucket) >= limit:
        AUTH_RATE_LIMIT_BUCKETS[client_key] = bucket
        retry_after = int(window_seconds - (now - bucket[0])) if bucket else window_seconds
        return True, max(retry_after, 1)
    bucket.append(now)
    AUTH_RATE_LIMIT_BUCKETS[client_key] = bucket
    return False, 0


def _clear_rate_limit(endpoint_key):
    client_key = f"{endpoint_key}:{_get_client_ip()}"
    AUTH_RATE_LIMIT_BUCKETS.pop(client_key, None)


def _get_user_verification_state(user_id):
    conn = get_db_connection()
    if not conn:
        return False
    try:
        cursor = conn.cursor(buffered=True)
        cursor.execute("SELECT email_verified FROM users WHERE id = %s", (user_id,))
        row = cursor.fetchone()
        cursor.close()
        conn.close()
        return bool(row and int(row[0]) == 1)
    except Exception:
        try:
            conn.close()
        except Exception:
            pass
        return False


def login_required(f):
    """Ensure that a user is logged in."""

    @wraps(f)
    def decorated_function(*args, **kwargs):
        if 'user_id' not in session or not session.get('role'):
            return jsonify({'error': 'Authentication required'}), 401
        return f(*args, **kwargs)

    return decorated_function


def role_required(*roles):
    """
    Ensure the current user has one of the required roles.
    Usage:
        @role_required('admin')
        @role_required('manager', 'admin')
    """

    def decorator(f):
        @wraps(f)
        def decorated_function(*args, **kwargs):
            role = (session.get('role') or '').strip().lower()
            user_id = session.get('user_id')

            if not user_id or not role:
                return jsonify({'error': 'Authentication required'}), 401
            if role not in roles:
                return jsonify({'error': 'Permission denied'}), 403
            if role in ('manager', 'admin') and not bool(session.get('email_verified')):
                return jsonify({
                    'error': 'Email verification required',
                    'verification_required': True
                }), 403
            return f(*args, **kwargs)

        return decorated_function

    return decorator

def get_db_connection():
    """Create and return database connection"""
    conn = None
    try:
        # Try connection with explicit parameters
        conn = mysql.connector.connect(
            host=DB_CONFIG['host'],
            user=DB_CONFIG['user'],
            password=DB_CONFIG['password'],
            database=DB_CONFIG['database'],
            charset=DB_CONFIG.get('charset', 'utf8mb4'),
            autocommit=False,
            raise_on_warnings=False
        )
        print(f"Successfully connected to database: {DB_CONFIG['database']}")
        return conn
    except Error as e:
        print(f"Error connecting to MySQL: {e}")
        return None
    except Exception as e:
        print(f"Unexpected error connecting to database: {e}")
        return None

@app.route('/csm_coordinates.json', methods=['GET'])
def get_csm_coordinates():
    """
    Serve the CSM coordinates JSON file.
    This avoids CORS issues when loading from file:// protocol.
    """
    try:
        script_dir = os.path.dirname(os.path.abspath(__file__))
        json_path = os.path.join(script_dir, 'csm_coordinates.json')
        
        if not os.path.exists(json_path):
            print(f"csm_coordinates.json not found at {json_path}")
            return jsonify({}), 404
        
        with open(json_path, 'r', encoding='utf-8') as f:
            data = json.load(f)
        
        return jsonify(data)
    except Exception as e:
        print(f"Error serving csm_coordinates.json: {e}")
        return jsonify({}), 500

@app.route('/catchment_areas', methods=['GET'])
def get_catchment_areas():
    """
    Return catchment area polygons as GeoJSON.
    Uses the Gipuzkoa_Martina.shp shapefile if GeoPandas is available.
    Results are cached in memory to avoid re-reading on every request.
    """
    global CATCHMENT_GEOJSON

    # If geopandas is not available, return an empty FeatureCollection
    if gpd is None:
        return jsonify({"type": "FeatureCollection", "features": []})

    try:
        if CATCHMENT_GEOJSON is None:
            script_dir = os.path.dirname(os.path.abspath(__file__))
            shapefile_path = os.path.join(script_dir, 'Gipuzkoa_Martina.shp')

            if not os.path.exists(shapefile_path):
                print(f"Gipuzkoa_Martina.shp not found at {shapefile_path}")
                return jsonify({"type": "FeatureCollection", "features": []})

            print("Loading catchment areas from shapefile for /catchment_areas endpoint...")
            gdf = gpd.read_file(shapefile_path)

            # Ensure CRS is WGS84 for web maps
            if gdf.crs is None or str(gdf.crs) != "EPSG:4326":
                gdf = gdf.to_crs("EPSG:4326")

            # Keep only relevant columns: geometry + CSM name
            keep_cols = ['geometry']
            if 'CSM' in gdf.columns:
                keep_cols.append('CSM')
            gdf = gdf[keep_cols]

            # Convert to GeoJSON string and cache
            CATCHMENT_GEOJSON = gdf.to_json()
            print("Catchment areas loaded and cached.")
            print(f"GeoJSON string length: {len(CATCHMENT_GEOJSON)} characters")
            print(f"Number of features: {len(gdf)}")

        # Return cached GeoJSON as JSON response
        # Note: gdf.to_json() returns a string, so we need to parse it first
        import json
        geojson_dict = json.loads(CATCHMENT_GEOJSON)
        return jsonify(geojson_dict)

    except Exception as e:
        print(f"Error in get_catchment_areas: {e}")
        import traceback
        traceback.print_exc()
        return jsonify({"type": "FeatureCollection", "features": []})
    except Error as e:
        print(f"Error connecting to MySQL (primary method): {e}")
        print(f"  Error code: {getattr(e, 'errno', 'unknown')}")
        print(f"  Attempted: host={DB_CONFIG['host']}, user={DB_CONFIG['user']}, database={DB_CONFIG['database']}")
        
        # Try alternative connection methods
        if conn:
            try:
                conn.close()
            except:
                pass
        
        try:
            print("Attempting alternative connection with 127.0.0.1...")
            conn = mysql.connector.connect(
                host='127.0.0.1',
                user='root',
                password='',
                database='glocal_db2',
                autocommit=False,
                raise_on_warnings=True
            )
            print("Alternative connection successful!")
            return conn
        except Exception as e2:
            print(f"Alternative connection also failed: {e2}")
            if conn:
                try:
                    conn.close()
                except:
                    pass
        return None

def execute_query(query, params=None, fetch_one=False):
    """Execute query and return results"""
    conn = None
    try:
        conn = get_db_connection()
        if not conn:
            print("Failed to establish database connection in execute_query")
            return None
        
        cursor = conn.cursor(dictionary=True)
        cursor.execute(query, params or ())
        
        if fetch_one:
            result = cursor.fetchone()
        else:
            result = cursor.fetchall()
        
        cursor.close()
        conn.commit()  # Commit any changes
        conn.close()
        return result
    except Error as e:
        print(f"MySQL Error executing query: {e}")
        print(f"Error code: {getattr(e, 'errno', 'unknown')}")
        print(f"Error message: {getattr(e, 'msg', str(e))}")
        print(f"Query preview: {query[:200]}...")
        if conn:
            try:
                conn.close()
            except:
                pass
        return None
        
        

# Initialize user authentication tables and default accounts
init_users_table_and_defaults()


@app.route('/login', methods=['POST'])
def login():
    """
    Authenticate a user (manager or admin).

    Expected JSON payload:
    {
        "username": "...",
        "password": "..."
    }
    """
    try:
        rate_limited, retry_after = _is_rate_limited('login', limit=12, window_seconds=300)
        if rate_limited:
            return jsonify({
                'error': 'Too many login attempts. Try again shortly.',
                'retry_after_seconds': retry_after
            }), 429

        data = request.get_json(silent=True) or {}
        username = (data.get('username') or data.get('email') or '').strip()
        password = data.get('password') or ''

        if not username or not password:
            return jsonify({'error': 'Username and password are required'}), 400

        conn = get_db_connection()
        if not conn:
            return jsonify({'error': 'Database connection failed'}), 500

        cursor = conn.cursor(dictionary=True)
        cursor.execute(
            """
            SELECT id, username, email, password_hash, role, email_verified, email_verified_at
            FROM users
            WHERE username = %s OR email = %s
            LIMIT 1
            """,
            (username, username),
        )
        user = cursor.fetchone()
        cursor.close()
        conn.close()

        if not user or not check_password_hash(user['password_hash'], password):
            return jsonify({'error': 'Invalid username or password'}), 401

        _clear_rate_limit('login')

        # Successful login: store session info
        session.permanent = True
        session['user_id'] = user['id']
        session['role'] = (user['role'] or '').lower()
        session['username'] = user['username']
        session['email'] = user.get('email')
        session['email_verified'] = bool(user.get('email_verified'))

        return jsonify(
            {
                'message': 'Login successful',
                'user': {
                    'id': user['id'],
                    'username': user['username'],
                    'email': user.get('email'),
                    'role': (user['role'] or '').lower(),
                    'email_verified': bool(user.get('email_verified')),
                },
                'verification_required': bool(
                    (user.get('role') or '').lower() in ('manager', 'admin') and not bool(user.get('email_verified'))
                ),
            }
        )
    except Exception as e:
        print(f"Error in /login: {e}")
        return jsonify({'error': 'Server error during login'}), 500


@app.route('/auth/manager/access', methods=['POST'])
def manager_access():
    """
    Manager / admin sign-in flow backed by the local `users` table.

    Expected JSON payload:
    {
        "email":    "<username or email>",
        "password": "<password>",
        "center":   "<optional center / facility name>"
    }
    """
    try:
        rate_limited, retry_after = _is_rate_limited('manager-access', limit=12, window_seconds=300)
        if rate_limited:
            return jsonify({
                'error': 'Too many attempts. Try again shortly.',
                'retry_after_seconds': retry_after
            }), 429

        data = request.get_json(silent=True) or {}
        identifier = (
            data.get('email')
            or data.get('username')
            or ''
        ).strip()
        password = data.get('password') or ''
        if not identifier or not password:
            return jsonify({'error': 'Username/email and password are required.'}), 400

        conn = get_db_connection()
        if not conn:
            return jsonify({'error': 'Database connection failed'}), 500

        try:
            cursor = conn.cursor(dictionary=True)
            cursor.execute(
                """
                SELECT id, username, email, password_hash, role, email_verified
                FROM users
                WHERE username = %s OR email = %s
                LIMIT 1
                """,
                (identifier, identifier),
            )
            user = cursor.fetchone()
            cursor.close()
        finally:
            conn.close()

        if not user or not check_password_hash(user['password_hash'], password):
            return jsonify({
                'authenticated': False,
                'error': 'Invalid username/email or password.'
            }), 401

        role = (user.get('role') or '').lower()
        if role not in ('manager', 'admin'):
            return jsonify({
                'authenticated': False,
                'error': 'Account is not authorized for manager/admin access.'
            }), 403

        session.permanent = True
        session['user_id'] = user['id']
        session['role'] = role
        session['username'] = user['username']
        session['email'] = user.get('email')
        session['email_verified'] = bool(user.get('email_verified'))
        _clear_rate_limit('manager-access')

        return jsonify({
            'authenticated': True,
            'message': f'{role.capitalize()} login successful.',
            'user': {
                'id': user['id'],
                'username': user['username'],
                'email': user.get('email'),
                'role': role,
                'email_verified': bool(user.get('email_verified'))
            },
            'verification_required': bool(
                role in ('manager', 'admin') and not bool(user.get('email_verified'))
            )
        }), 200

    except Exception as e:
        print(f"Error in /auth/manager/access: {e}")
        return jsonify({'error': 'Server error in manager access flow'}), 500


@app.route('/logout', methods=['POST'])
def logout():
    """Clear the current session."""
    session.clear()
    return jsonify({'message': 'Logged out successfully'})


@app.route('/auth/me', methods=['GET'])
def auth_me():
    """Return current authenticated session information."""
    user_id = session.get('user_id')
    role = (session.get('role') or '').lower()
    username = session.get('username')
    email = session.get('email')

    if not user_id or not role:
        return jsonify({'authenticated': False, 'user': None})

    verified = bool(session.get('email_verified'))
    if role in ('manager', 'admin'):
        verified = _get_user_verification_state(user_id)
        session['email_verified'] = verified

    return jsonify({
        'authenticated': True,
        'verification_required': bool(role in ('manager', 'admin') and not verified),
        'user': {
            'id': user_id,
            'username': username,
            'email': email,
            'role': role,
            'email_verified': verified,
        }
    })


@app.route('/auth/request-verification', methods=['POST'])
@login_required
def request_email_verification():
    """Create a one-time email verification token for current user."""
    role = (session.get('role') or '').lower()
    user_id = session.get('user_id')
    if role not in ('manager', 'admin'):
        return jsonify({'error': 'Verification is only required for manager/admin accounts'}), 403

    if _get_user_verification_state(user_id):
        session['email_verified'] = True
        return jsonify({'message': 'Account already verified', 'already_verified': True})

    rate_limited, retry_after = _is_rate_limited('request-verification', limit=5, window_seconds=3600)
    if rate_limited:
        return jsonify({
            'error': 'Too many verification requests. Try again later.',
            'retry_after_seconds': retry_after
        }), 429

    token = secrets.token_urlsafe(24)
    token_hash = hashlib.sha256(token.encode('utf-8')).hexdigest()
    expires_at = datetime.utcnow() + timedelta(minutes=30)

    conn = get_db_connection()
    if not conn:
        return jsonify({'error': 'Database connection failed'}), 500

    try:
        cursor = conn.cursor(buffered=True)
        cursor.execute(
            "UPDATE email_verification_tokens SET used_at = %s WHERE user_id = %s AND used_at IS NULL",
            (datetime.utcnow(), user_id)
        )
        cursor.execute(
            """
            INSERT INTO email_verification_tokens (user_id, token_hash, expires_at)
            VALUES (%s, %s, %s)
            """,
            (user_id, token_hash, expires_at)
        )
        conn.commit()
        cursor.close()
        conn.close()
    except Exception as e:
        try:
            conn.rollback()
            conn.close()
        except Exception:
            pass
        return jsonify({'error': f'Failed to create verification token: {str(e)}'}), 500

    response = {
        'message': 'Verification token generated. Check your email for the code.',
        'expires_at': expires_at.isoformat() + 'Z'
    }
    if AUTH_DEBUG_TOKENS:
        response['dev_verification_token'] = token
    return jsonify(response), 201


@app.route('/auth/verify-email', methods=['POST'])
@login_required
def verify_email_token():
    """Verify current manager/admin account using one-time token."""
    role = (session.get('role') or '').lower()
    user_id = session.get('user_id')
    if role not in ('manager', 'admin'):
        return jsonify({'error': 'Verification is only required for manager/admin accounts'}), 403

    rate_limited, retry_after = _is_rate_limited('verify-email', limit=10, window_seconds=3600)
    if rate_limited:
        return jsonify({
            'error': 'Too many verification attempts. Try again later.',
            'retry_after_seconds': retry_after
        }), 429

    data = request.get_json(silent=True) or {}
    token = (data.get('token') or '').strip()
    if not token:
        return jsonify({'error': 'Verification token is required'}), 400

    token_hash = hashlib.sha256(token.encode('utf-8')).hexdigest()
    conn = get_db_connection()
    if not conn:
        return jsonify({'error': 'Database connection failed'}), 500

    try:
        cursor = conn.cursor(dictionary=True)
        cursor.execute(
            """
            SELECT id, expires_at
            FROM email_verification_tokens
            WHERE user_id = %s AND token_hash = %s AND used_at IS NULL
            LIMIT 1
            """,
            (user_id, token_hash)
        )
        token_row = cursor.fetchone()

        if not token_row:
            cursor.close()
            conn.close()
            return jsonify({'error': 'Invalid or already-used token'}), 400

        expires_at = token_row.get('expires_at')
        if not expires_at or expires_at < datetime.utcnow():
            cursor.execute(
                "UPDATE email_verification_tokens SET used_at = %s WHERE id = %s",
                (datetime.utcnow(), token_row['id'])
            )
            conn.commit()
            cursor.close()
            conn.close()
            return jsonify({'error': 'Token expired. Request a new verification token.'}), 400

        cursor.execute(
            """
            UPDATE users
            SET email_verified = 1, email_verified_at = %s
            WHERE id = %s
            """,
            (datetime.utcnow(), user_id)
        )
        cursor.execute(
            "UPDATE email_verification_tokens SET used_at = %s WHERE id = %s",
            (datetime.utcnow(), token_row['id'])
        )

        conn.commit()
        cursor.close()
        conn.close()
    except Exception as e:
        try:
            conn.rollback()
            conn.close()
        except Exception:
            pass
        return jsonify({'error': f'Email verification failed: {str(e)}'}), 500

    session['email_verified'] = True
    return jsonify({'message': 'Email verified successfully', 'email_verified': True})


@app.route('/admin/login', methods=['GET'])
def admin_login_page():
    """
    Simple HTML login page for managers/admins.
    Submits credentials to POST /login via JavaScript.
    """
    login_html = """
    <!DOCTYPE html>
    <html lang="en">
    <head>
        <meta charset="UTF-8">
        <title>Admin Login</title>
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <style>
            body {
                font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
                margin: 0;
                min-height: 100vh;
                display: flex;
                align-items: center;
                justify-content: center;

                /* Background image */
                background-image: url('/static/frontpage.jpg');
                background-size: cover;
                background-position: center;
                background-repeat: no-repeat;
                position: relative;
            }

            /* Dark overlay to improve contrast */
            body::before {
                content: "";
                position: fixed;
                inset: 0;
                background: rgba(15, 23, 42, 0.45);
                pointer-events: none;
                z-index: 0;
            }

            .card {
                position: relative;
                z-index: 1;
                width: 100%;
                max-width: 420px;
                padding: 32px 32px 28px;
                border-radius: 20px;

                /* Glassmorphism blending with background */
                background: rgba(15, 23, 42, 0.55);
                box-shadow: 0 24px 60px rgba(15, 23, 42, 0.7);
                backdrop-filter: blur(18px) saturate(130%);
                -webkit-backdrop-filter: blur(18px) saturate(130%);
                border: 1px solid rgba(148, 163, 184, 0.6);
            }

            h1 {
                font-size: 1.4rem;
                margin-bottom: 0.25rem;
                text-align: center;
                color: #f9fafb;
            }
            p {
                margin: 0 0 1.5rem;
                font-size: 0.9rem;
                color: #d1d5db;
                text-align: center;
            }
            label {
                display: block;
                margin-bottom: 0.35rem;
                font-size: 0.85rem;
                color: #e5e7eb;
                font-weight: 500;
            }
            input {
                width: 100%;
                padding: 0.6rem 0.7rem;
                border-radius: 0.5rem;
                border: 1px solid rgba(148, 163, 184, 0.9);
                background: rgba(15, 23, 42, 0.8);
                color: #e5e7eb;
                font-size: 0.9rem;
                margin-bottom: 0.9rem;
                box-sizing: border-box;
            }
            input::placeholder {
                color: #9ca3af;
            }
            input:focus {
                outline: none;
                border-color: #a5b4fc;
                box-shadow: 0 0 0 1px #a5b4fc;
            }
            button {
                width: 100%;
                padding: 0.7rem 0.75rem;
                border-radius: 999px;
                border: none;
                background: linear-gradient(135deg, #4f46e5, #6366f1);
                color: white;
                font-size: 0.95rem;
                font-weight: 600;
                cursor: pointer;
                margin-top: 0.4rem;
                box-shadow: 0 12px 30px rgba(79, 70, 229, 0.65);
            }
            button:hover {
                background: linear-gradient(135deg, #4338ca, #4f46e5);
            }
            .error {
                margin-top: 0.75rem;
                color: #fecaca;
                font-size: 0.8rem;
                text-align: center;
            }
        </style>
    </head>
    <body>
        <div class="card">
            <h1>Mental Health Services Dashboard</h1>
            <p>Manager / Admin login</p>
            <form id="loginForm">
                <label for="username">Username</label>
                <input id="username" name="username" autocomplete="username" required>

                <label for="password">Password</label>
                <input id="password" name="password" type="password" autocomplete="current-password" required>

                <button type="submit">Login</button>
                <div id="error" class="error" style="display:none;"></div>
            </form>
        </div>
        <script>
            const form = document.getElementById('loginForm');
            const errorEl = document.getElementById('error');

            form.addEventListener('submit', async (e) => {
                e.preventDefault();
                errorEl.style.display = 'none';
                const payload = {
                    username: form.username.value.trim(),
                    password: form.password.value
                };
                try {
                    const resp = await fetch('/login', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(payload),
                        credentials: 'include'
                    });
                    const data = await resp.json();
                    if (!resp.ok) {
                        errorEl.textContent = data.error || 'Login failed';
                        errorEl.style.display = 'block';
                        return;
                    }
                    window.location.href = '/admin/dashboard';
                } catch (err) {
                    errorEl.textContent = 'Network error while logging in';
                    errorEl.style.display = 'block';
                }
            });
        </script>
    </body>
    </html>
    """
    return render_template_string(login_html)


@app.route('/admin/dashboard', methods=['GET'])
@login_required
def admin_dashboard():
    """Minimal admin dashboard placeholder."""
    username = session.get('username', 'unknown')
    role = session.get('role', 'unknown')
    return jsonify(
        {
            'message': 'Admin dashboard',
            'user': {'username': username, 'role': role},
        }
    )

@app.route('/services', methods=['GET'])
def get_services():
    """Get all services with full details"""
    try:
        # First, test basic connection with a simple query
        test_query = "SELECT COUNT(*) as count FROM bsic"
        test_result = execute_query(test_query, fetch_one=True)
        
        if test_result is None:
            print("Basic connection test failed")
            return jsonify({
                'error': 'Database connection failed',
                'details': 'Could not connect to glocal_db2 database',
                'suggestion': 'Please check: 1) MySQL server is running, 2) Database glocal_db2 exists, 3) Credentials are correct'
            }), 500
        
        print(f"Connection test successful. Found {test_result.get('count', 0)} services in bsic table")
        
        # Now run the full query
        # Extract coordinates from geometry using a simpler approach to avoid sort memory issues
        # We'll calculate centroids in a subquery to avoid large GeoJSON strings in main sort
        query = """
            SELECT 
                b.id_bsic,
                COALESCE(m.id_mtc, 0) as id_mtc,
                COALESCE(m.mtc, 'Unknown Service') as service_name,
                COALESCE(m.type, 'N/A') as service_type,
                COALESCE(mun.municipality, 'N/A') as city,
                COALESCE(r.region, 'N/A') as region,
                COALESCE(c.country, 'N/A') as country,
                COALESCE(st.sector_name, 'N/A') as sector,
                COALESCE(ca.client_age_group, 'N/A') as age_group,
                COALESCE(dc.desde_code, 'N/A') as desde_code,
                COALESCE(res.beds, 0) as beds,
                COALESCE(res.places, 0) as places,
                COALESCE(res.users, res.beds, res.places, 0) as capacity,
                COALESCE((SELECT SUM(bs.staff_count) 
                 FROM bsic_staff bs 
                 WHERE bs.id_bsic = b.id_bsic), 0) as staff_count,
                m.address,
                m.phone,
                m.latitude as stored_latitude,
                m.longitude as stored_longitude,
                m.geocode_source as stored_coord_source,
                -- Get geometry ID for later lookup (avoid large strings in sort)
                CASE 
                    WHEN m.geometry IS NOT NULL THEN m.id_mtc
                    WHEN ct.geometry IS NOT NULL THEN ct.id_census_tract
                    ELSE NULL
                END as geometry_source_id,
                CASE 
                    WHEN m.geometry IS NOT NULL THEN 'mtc'
                    WHEN ct.geometry IS NOT NULL THEN 'census_tract'
                    ELSE NULL
                END as geometry_source_table
            FROM bsic b
            LEFT JOIN mtc m ON b.id_mtc = m.id_mtc
            LEFT JOIN census_tract ct ON m.id_census_tract = ct.id_census_tract
            LEFT JOIN municipality mun ON ct.id_municipality = mun.id_municipality
            LEFT JOIN region r ON mun.id_region = r.id_region
            LEFT JOIN country c ON r.id_country = c.id_country
            LEFT JOIN bsic_sector bs_sect ON b.id_bsic = bs_sect.id_bsic
            LEFT JOIN sector_type st ON bs_sect.id_sector_type = st.id_sector_type
            LEFT JOIN client_age ca ON b.id_client_age = ca.id_client_age
            LEFT JOIN desde_code dc ON b.desde_code = dc.id_desde_code
            LEFT JOIN resources res ON b.id_bsic = res.id_bsic
            WHERE b.id_bsic IS NOT NULL
            ORDER BY COALESCE(m.mtc, 'Unknown')
        """
        
        services = execute_query(query)
        
        if services is None:
            # Try a simpler query to diagnose the issue
            print("Main query failed, trying simple connection test...")
            test_conn = get_db_connection()
            if test_conn:
                test_conn.close()
                return jsonify({
                    'error': 'Query execution failed but connection works. Check query syntax.',
                    'hint': 'The database connection is working, but the query may have an issue.'
                }), 500
            else:
                return jsonify({
                    'error': 'Database connection failed. Please check if MySQL is running and glocal_db2 database exists.',
                    'troubleshooting': [
                        '1. Verify MySQL is running: mysql -u root -e "SELECT 1"',
                        '2. Check database exists: mysql -u root -e "SHOW DATABASES LIKE \'glocal_db2\'"',
                        '3. Verify credentials in api.py DB_CONFIG',
                        '4. Check Flask server terminal for detailed error messages'
                    ]
                }), 500
        
        if not services:
            return jsonify({'error': 'No services found in database. Please ensure data has been imported.'}), 404
        
        # Determine role strictly from authenticated session
        user_role = (session.get('role') or 'user').lower()
        is_manager_or_admin = user_role in ('admin', 'manager')
        
        # Batch fetch geometries to avoid multiple queries
        geometry_cache = {}
        if shape is not None:
            try:
                geom_conn = get_db_connection()
                if geom_conn:
                    # Collect unique geometry sources
                    geometry_sources = {}
                    for service in services:
                        table = service.get('geometry_source_table')
                        source_id = service.get('geometry_source_id')
                        if table and source_id:
                            key = f"{table}_{source_id}"
                            if key not in geometry_sources:
                                geometry_sources[key] = (table, source_id)
                    
                    # Batch fetch all geometries
                    cursor = geom_conn.cursor(dictionary=True)
                    for key, (table, source_id) in geometry_sources.items():
                        try:
                            geom_query = f"""
                                SELECT ST_AsGeoJSON(geometry) as geom_json
                                FROM {table}
                                WHERE id_{table} = %s
                                LIMIT 1
                            """
                            cursor.execute(geom_query, (source_id,))
                            geom_result = cursor.fetchone()
                            if geom_result and geom_result.get('geom_json'):
                                geometry_cache[key] = geom_result['geom_json']
                        except Exception as e:
                            print(f"Warning: Could not fetch geometry for {key}: {e}")
                    cursor.close()
                    geom_conn.close()
            except Exception as e:
                print(f"Warning: Could not batch fetch geometries: {e}")
        
        # Format services
        formatted_services = []
        for service in services:
            service_data = {
                'id': service.get('id_bsic'),
                'id_mtc': service.get('id_mtc'),
                'service_name': service.get('service_name') or 'N/A',
                'city': service.get('city') or 'N/A',
                'region': service.get('region') or 'N/A',
                'country': service.get('country') or 'N/A',
                'sector': service.get('sector') or 'N/A',
                'service_type': service.get('service_type') or 'N/A',
                'age_group': service.get('age_group') or 'N/A',
                'beds': int(service.get('beds') or 0),
                'places': int(service.get('places') or 0),
                'capacity': int(service.get('capacity') or 0),
                'staff': int(service.get('staff_count') or 0),
                'staff_count': int(service.get('staff_count') or 0),
                'address': service.get('address') or '',
                'phone': service.get('phone') or '',
                'coordinate_source': 'none'
            }

            # 1) Prefer persisted service-level coordinates from mtc.
            stored_lat = service.get('stored_latitude')
            stored_lng = service.get('stored_longitude')
            try:
                if stored_lat is not None and stored_lng is not None:
                    lat = float(stored_lat)
                    lng = float(stored_lng)
                    # Handle potential swapped order safely.
                    if 42.5 < lat < 44.0 and -3.0 < lng < -1.0:
                        service_data['latitude'] = lat
                        service_data['longitude'] = lng
                        service_data['coordinate_source'] = service.get('stored_coord_source') or 'stored_mtc_coordinates'
                    elif 42.5 < lng < 44.0 and -3.0 < lat < -1.0:
                        service_data['latitude'] = lng
                        service_data['longitude'] = lat
                        service_data['coordinate_source'] = service.get('stored_coord_source') or 'stored_mtc_coordinates'
            except Exception:
                pass

            # 2) Fall back to geometry-derived representative point.
            if 'latitude' not in service_data:
                geometry_source_table = service.get('geometry_source_table')
                geometry_source_id = service.get('geometry_source_id')
                if geometry_source_table and geometry_source_id and shape is not None:
                    try:
                        key = f"{geometry_source_table}_{geometry_source_id}"
                        geom_json = geometry_cache.get(key)
                        if geom_json:
                            geom_dict = json.loads(geom_json)
                            geom = shape(geom_dict)
                            point = geom.representative_point()
                            raw_x = float(point.x)
                            raw_y = float(point.y)
                            if 42.5 < raw_x < 44.0 and -3.0 < raw_y < -1.0:
                                lat, lng = raw_x, raw_y
                            else:
                                lat, lng = raw_y, raw_x

                            service_data['latitude'] = lat
                            service_data['longitude'] = lng
                            service_data['coordinate_source'] = 'geometry'
                    except Exception as e:
                        # If geometry parsing fails, skip coordinates
                        print(f"Warning: Could not parse geometry for service {service.get('id_bsic')}: {e}")
                        pass
            
            # Only include DESDE code for managers and admins
            if is_manager_or_admin:
                service_data['desde_code'] = service.get('desde_code') or 'N/A'
            
            formatted_services.append(service_data)
        
        print(f"Successfully retrieved {len(formatted_services)} services") 
        return jsonify(formatted_services)
    
    except Exception as e:
        print(f"Error in get_services: {e}")
        import traceback
        traceback.print_exc()
        return jsonify({'error': f'Database error: {str(e)}'}), 500

@app.route('/service/<int:service_id>', methods=['GET'])
def get_service(service_id):
    """Get detailed information about a specific service"""
    try:
        # Get basic service info
        query = """
            SELECT 
                b.id_bsic,
                m.id_mtc,
                m.mtc as service_name,
                m.type as service_type,
                mun.municipality as city,
                r.region,
                c.country,
                st.sector_name as sector,
                ca.client_age_group as age_group,
                dg.diagnostic_group,
                dc.desde_code,
                res.beds,
                res.places,
                res.users as capacity,
                m.address,
                m.phone
            FROM bsic b
            LEFT JOIN mtc m ON b.id_mtc = m.id_mtc
            LEFT JOIN census_tract ct ON m.id_census_tract = ct.id_census_tract
            LEFT JOIN municipality mun ON ct.id_municipality = mun.id_municipality
            LEFT JOIN region r ON mun.id_region = r.id_region
            LEFT JOIN country c ON r.id_country = c.id_country
            LEFT JOIN bsic_sector bs_sect ON b.id_bsic = bs_sect.id_bsic
            LEFT JOIN sector_type st ON bs_sect.id_sector_type = st.id_sector_type
            LEFT JOIN client_age ca ON b.id_client_age = ca.id_client_age
            LEFT JOIN diagnostic_group dg ON b.id_diagnostic_group = dg.id_diagnostic_group
            LEFT JOIN desde_code dc ON b.desde_code = dc.id_desde_code
            LEFT JOIN resources res ON b.id_bsic = res.id_bsic
            WHERE b.id_bsic = %s OR m.id_mtc = %s
            LIMIT 1
        """
        
        # Ensure service_id is an integer
        try:
            service_id = int(service_id)
        except (ValueError, TypeError):
            return jsonify({'error': 'Invalid service ID format'}), 400
        
        # Use direct connection to get better error handling
        conn = get_db_connection()
        if not conn:
            return jsonify({'error': 'Database connection failed'}), 500
        
        try:
            cursor = conn.cursor(dictionary=True)
            cursor.execute(query, (service_id, service_id))
            service = cursor.fetchone()
            cursor.close()
            conn.close()
            
            if not service:
                return jsonify({'error': f'Service not found with ID: {service_id}'}), 404
        except Error as e:
            if conn:
                try:
                    conn.close()
                except:
                    pass
            print(f"MySQL Error in get_service: {e}")
            return jsonify({'error': f'Database error: {str(e)}'}), 500
        except Exception as e:
            if conn:
                try:
                    conn.close()
                except:
                    pass
            print(f"Error in get_service: {e}")
            import traceback
            traceback.print_exc()
            return jsonify({'error': f'Server error: {str(e)}'}), 500
        
        # Get staff information
        staff_query = """
            SELECT 
                st.staff_type_name,
                bs.staff_count
            FROM bsic_staff bs
            LEFT JOIN staff_type st ON bs.id_staff_type = st.id_staff_type
            WHERE bs.id_bsic = %s
        """
        
        staff_data = execute_query(staff_query, (service.get('id_bsic'),))
        staff_dict = {}
        if staff_data:
            for staff in staff_data:
                staff_dict[staff.get('staff_type_name', 'Unknown')] = staff.get('staff_count', 0)
        
        # Determine role strictly from authenticated session
        user_role = (session.get('role') or 'user').lower()
        is_manager_or_admin = user_role in ('admin', 'manager')
        
        # Format response
        response = {
            'id': service.get('id_bsic'),
            'id_mtc': service.get('id_mtc'),
            'id_bsic': service.get('id_bsic'),
            'service_name': service.get('service_name') or 'N/A',
            'name': service.get('service_name') or 'N/A',
            'address': service.get('address') or 'Not specified',
            'phone': service.get('phone') or 'Not specified',
            'city': service.get('city') or 'Not specified',
            'region': service.get('region') or 'Not specified',
            'country': service.get('country') or 'Not specified',
            'sector': service.get('sector') or 'Not specified',
            'service_type': service.get('service_type') or 'Not specified',
            'age_group': service.get('age_group') or 'Not specified',
            'diagnostic_group': service.get('diagnostic_group') or 'Not specified',
            'beds': service.get('beds') or 0,
            'places': service.get('places') or 0,
            'capacity': service.get('capacity') or service.get('beds') or 0,
            'staff': staff_dict
        }
        
        # Only include DESDE code for managers and admins
        if is_manager_or_admin:
            response['desde_code'] = service.get('desde_code') or 'Not specified'
        
        return jsonify(response)
    
    except Exception as e:
        print(f"Error in get_service: {e}")
        return jsonify({'error': str(e)}), 500

@app.route('/filters', methods=['GET'])
def get_filters():
    """Get all available filter options"""
    try:
        filters = {}
        
        # Get regions
        region_query = """
            SELECT DISTINCT r.region as value, r.region as label
            FROM region r
            JOIN municipality mun ON r.id_region = mun.id_region
            JOIN census_tract ct ON mun.id_municipality = ct.id_municipality
            JOIN mtc m ON ct.id_census_tract = m.id_census_tract
            JOIN bsic b ON m.id_mtc = b.id_mtc
            WHERE r.region IS NOT NULL AND r.region != ''
            ORDER BY r.region
        """
        filters['regions'] = execute_query(region_query) or []
        
        # Get countries
        country_query = """
            SELECT DISTINCT c.country as value, c.country as label
            FROM country c
            JOIN region r ON c.id_country = r.id_country
            JOIN municipality mun ON r.id_region = mun.id_region
            JOIN census_tract ct ON mun.id_municipality = ct.id_municipality
            JOIN mtc m ON ct.id_census_tract = m.id_census_tract
            JOIN bsic b ON m.id_mtc = b.id_mtc
            WHERE c.country IS NOT NULL AND c.country != ''
            ORDER BY c.country
        """
        filters['countries'] = execute_query(country_query) or []
        
        # Get cities
        city_query = """
            SELECT DISTINCT mun.municipality as value, mun.municipality as label
            FROM municipality mun
            JOIN census_tract ct ON mun.id_municipality = ct.id_municipality
            JOIN mtc m ON ct.id_census_tract = m.id_census_tract
            JOIN bsic b ON m.id_mtc = b.id_mtc
            WHERE mun.municipality IS NOT NULL AND mun.municipality != ''
            ORDER BY mun.municipality
        """
        filters['cities'] = execute_query(city_query) or []
        
        # Get sectors
        sector_query = """
            SELECT DISTINCT st.sector_name as value, st.sector_name as label
            FROM sector_type st
            JOIN bsic_sector bs ON st.id_sector_type = bs.id_sector_type
            JOIN bsic b ON bs.id_bsic = b.id_bsic
            WHERE st.sector_name IS NOT NULL AND st.sector_name != ''
            ORDER BY st.sector_name
        """
        filters['sectors'] = execute_query(sector_query) or []
        
        # Get service types
        service_type_query = """
            SELECT DISTINCT m.type as value, m.type as label
            FROM mtc m
            JOIN bsic b ON m.id_mtc = b.id_mtc
            WHERE m.type IS NOT NULL AND m.type != ''
            ORDER BY m.type
        """
        filters['service_types'] = execute_query(service_type_query) or []
        
        # Get age groups
        age_group_query = """
            SELECT DISTINCT ca.client_age_group as value, ca.client_age_group as label
            FROM client_age ca
            JOIN bsic b ON ca.id_client_age = b.id_client_age
            WHERE ca.client_age_group IS NOT NULL AND ca.client_age_group != ''
            ORDER BY ca.client_age_group
        """
        filters['age_groups'] = execute_query(age_group_query) or []
        
        # Get DESDE codes
        desde_query = """
            SELECT DISTINCT dc.desde_code as value, dc.desde_code as label
            FROM desde_code dc
            JOIN bsic b ON dc.id_desde_code = b.desde_code
            WHERE dc.desde_code IS NOT NULL AND dc.desde_code != ''
            ORDER BY dc.desde_code
        """
        filters['desde_codes'] = execute_query(desde_query) or []
        
        return jsonify(filters)
    
    except Exception as e:
        print(f"Error in get_filters: {e}")
        return jsonify({'error': str(e)}), 500

@app.route('/analytics', methods=['GET'])
def get_analytics():
    """Get analytics data"""
    try:
        analytics = {}
        
        # Services per region
        region_query = """
            SELECT 
                r.region,
                COUNT(DISTINCT b.id_bsic) as count
            FROM bsic b
            JOIN mtc m ON b.id_mtc = m.id_mtc
            JOIN census_tract ct ON m.id_census_tract = ct.id_census_tract
            JOIN municipality mun ON ct.id_municipality = mun.id_municipality
            JOIN region r ON mun.id_region = r.id_region
            WHERE r.region IS NOT NULL
            GROUP BY r.region
            ORDER BY count DESC
        """
        region_data = execute_query(region_query) or []
        analytics['services_per_region'] = {
            item['region']: item['count'] for item in region_data
        }
        
        # Services per sector
        sector_query = """
            SELECT 
                st.sector_name as sector,
                COUNT(DISTINCT b.id_bsic) as count
            FROM bsic b
            JOIN bsic_sector bs ON b.id_bsic = bs.id_bsic
            JOIN sector_type st ON bs.id_sector_type = st.id_sector_type
            WHERE st.sector_name IS NOT NULL
            GROUP BY st.sector_name
            ORDER BY count DESC
        """
        sector_data = execute_query(sector_query) or []
        analytics['services_per_sector'] = {
            item['sector']: item['count'] for item in sector_data
        }
        
        # Age group distribution
        age_query = """
            SELECT 
                ca.client_age_group,
                COUNT(DISTINCT b.id_bsic) as count
            FROM bsic b
            JOIN client_age ca ON b.id_client_age = ca.id_client_age
            WHERE ca.client_age_group IS NOT NULL
            GROUP BY ca.client_age_group
            ORDER BY count DESC
        """
        age_data = execute_query(age_query) or []
        analytics['age_group_distribution'] = {
            item['client_age_group']: item['count'] for item in age_data
        }
        
        # Staff distribution
        staff_query = """
            SELECT 
                st.staff_type_name,
                SUM(bs.staff_count) as total
            FROM bsic_staff bs
            JOIN staff_type st ON bs.id_staff_type = st.id_staff_type
            WHERE st.staff_type_name IS NOT NULL
            GROUP BY st.staff_type_name
            ORDER BY total DESC
            LIMIT 10
        """
        staff_data = execute_query(staff_query) or []
        analytics['staff_distribution'] = {
            item['staff_type_name']: float(item['total']) if item['total'] else 0 for item in staff_data
        }
        
        # Largest facilities by capacity
        capacity_query = """
            SELECT 
                m.mtc as name,
                COALESCE(res.beds, res.places, res.users, 0) as capacity
            FROM bsic b
            JOIN mtc m ON b.id_mtc = m.id_mtc
            LEFT JOIN resources res ON b.id_bsic = res.id_bsic
            WHERE COALESCE(res.beds, res.places, res.users, 0) > 0
            ORDER BY capacity DESC
            LIMIT 10
        """
        capacity_data = execute_query(capacity_query) or []
        analytics['largest_facilities'] = [
            {'name': item['name'], 'capacity': item['capacity'] or 0}
            for item in capacity_data
        ]
        
        return jsonify(analytics)
    
    except Exception as e:
        print(f"Error in get_analytics: {e}")
        return jsonify({'error': str(e)}), 500

@app.route('/status', methods=['GET'])
def get_status():
    """Get overall statistics"""
    try:
        # Test connection first
        conn = get_db_connection()
        if not conn:
            return jsonify({
                'error': 'Database connection failed',
                'status': 'offline',
                'database': 'glocal_db2',
                'total_services': 0,
                'available_beds': 0,
                'available_places': 0
            }), 500
        
        conn.close()
        
        # Total services
        total_query = "SELECT COUNT(DISTINCT id_bsic) as total FROM bsic"
        total_result = execute_query(total_query, fetch_one=True)
        total_services = int(total_result['total']) if total_result and total_result.get('total') else 0
        
        # Total beds
        beds_query = "SELECT SUM(COALESCE(beds, 0)) as total FROM resources"
        beds_result = execute_query(beds_query, fetch_one=True)
        available_beds = int(beds_result['total']) if beds_result and beds_result.get('total') else 0
        
        # Total places
        places_query = "SELECT SUM(COALESCE(places, 0)) as total FROM resources"
        places_result = execute_query(places_query, fetch_one=True)
        available_places = int(places_result['total']) if places_result and places_result.get('total') else 0
        
        return jsonify({
            'total_services': total_services,
            'available_beds': available_beds,
            'available_places': available_places,
            'status': 'online',
            'database': 'glocal_db2'
        })
    
    except Exception as e:
        print(f"Error in get_status: {e}")
        import traceback
        traceback.print_exc()
        return jsonify({
            'error': str(e),
            'status': 'error',
            'database': 'glocal_db2',
            'total_services': 0,
            'available_beds': 0,
            'available_places': 0
        }), 500

@app.route('/suggest_desde', methods=['POST'])
@role_required('manager', 'admin')
def suggest_desde():
    """
    Suggest a DESDE code based on service form responses.
    Only accessible to managers and admins.
    
    Expected JSON payload:
    {
        "service_type": "residential-care|day-care|community-outpatient|crisis-intervention|...",
        "overnight_accommodation": true|false,
        "crisis_service": true|false,
        "level_of_support": "24h|daily|lt-5-days",
        "max_length_of_stay": "lt-72h|72h-4w|4w-12m|gt-12m|no-fixed-stay",
        "hospital_based": true|false,
        "outreach_support": true|false,
        "age_group": "AX|CX|OX|GX|...",
        "diagnostic_group": "F20|F0-F9|F10-19|..."
    }
    
    Returns:
    {
        "desde_code": "AX-[F20]-R11|R11|D4|O8|...",
        "confidence": "high|medium|low",
        "reason": "Explanation of why this code was suggested"
    }
    """
    try:
        # Get request data
        data = request.get_json(silent=True) or {}
        
        # Extract form fields
        service_type = data.get('service_type', '').strip().lower()
        overnight_accommodation = data.get('overnight_accommodation', False)
        crisis_service = data.get('crisis_service', False)
        level_of_support = data.get('level_of_support', '').strip().lower()
        max_length_of_stay = data.get('max_length_of_stay', '').strip().lower()
        hospital_based = data.get('hospital_based', False)
        outreach_support = data.get('outreach_support', False)
        age_group = str(data.get('age_group', 'AX') or 'AX').strip().upper()
        diagnostic_group = str(data.get('diagnostic_group', 'F0-F9') or 'F0-F9').strip().upper()

        diagnostic_group = diagnostic_group.strip('[]')
        if not age_group:
            age_group = 'AX'
        if not diagnostic_group:
            diagnostic_group = 'F0-F9'
        
        # Convert string booleans to actual booleans
        if isinstance(overnight_accommodation, str):
            overnight_accommodation = overnight_accommodation.lower() in ('yes', 'true', '1')
        if isinstance(crisis_service, str):
            crisis_service = crisis_service.lower() in ('yes', 'true', '1')
        if isinstance(hospital_based, str):
            hospital_based = hospital_based.lower() in ('yes', 'true', '1')
        if isinstance(outreach_support, str):
            outreach_support = outreach_support.lower() in ('yes', 'true', '1')
        
        # Rule-based base DESDE classification
        base_code = None
        confidence = "low"
        reason = ""
        
        # Priority 1: Crisis services
        if crisis_service:
            base_code = "O3"
            confidence = "high"
            reason = "Crisis intervention service identified"
        
        # Priority 2: Residential services with overnight accommodation
        elif overnight_accommodation and service_type in ('residential-care', 'residential'):
            if level_of_support == '24h' or level_of_support == '24-hour':
                base_code = "R11"
                confidence = "high"
                reason = "Residential service with 24-hour support"
            elif max_length_of_stay in ('gt-12m', 'more than 12 months'):
                base_code = "R8.2"
                confidence = "medium"
                reason = "Long-term residential care service"
            elif max_length_of_stay in ('4w-12m', '4 weeks – 12 months'):
                base_code = "R12"
                confidence = "medium"
                reason = "Medium-term residential care service"
            else:
                base_code = "R11"
                confidence = "medium"
                reason = "Residential service with overnight accommodation"
        
        # Priority 3: Day care services
        elif service_type in ('day-care', 'day-care / day hospital', 'day hospital'):
            base_code = "D4"
            confidence = "high"
            reason = "Day care / day hospital service"
        
        # Priority 4: Community outpatient services
        elif service_type in ('community-outpatient', 'community outpatient service'):
            if outreach_support:
                base_code = "O8"
                confidence = "high"
                reason = "Community outpatient service with outreach support"
            else:
                base_code = "O8.1"
                confidence = "medium"
                reason = "Community outpatient service"
        
        # Priority 5: Outreach / home support
        elif service_type in ('outreach-home-support', 'outreach / home support'):
            base_code = "O8"
            confidence = "high"
            reason = "Outreach / home support service"
        
        # Priority 6: Rehabilitation services
        elif service_type == 'rehabilitation':
            if overnight_accommodation:
                base_code = "R4"
                confidence = "medium"
                reason = "Residential rehabilitation service"
            else:
                base_code = "D4.3"
                confidence = "medium"
                reason = "Day rehabilitation service"
        
        # Priority 7: Information / coordination services
        elif service_type in ('information-coordination', 'information / coordination service'):
            base_code = "O8.1"
            confidence = "medium"
            reason = "Information / coordination service"
        
        # Priority 8: Hospital-based services
        elif hospital_based:
            if overnight_accommodation:
                base_code = "R6I"
                confidence = "medium"
                reason = "Hospital-based inpatient service"
            else:
                base_code = "O8"
                confidence = "low"
                reason = "Hospital-based outpatient service"

        # Default: Unknown if no rule matches
        if not base_code:
            return jsonify({
                'desde_code': 'Unknown',
                'confidence': 'low',
                'reason': 'No matching classification rule found. Please review service characteristics.'
            })

        full_candidate = f"{age_group}-[{diagnostic_group}]-{base_code}"

        # Try increasingly broad DB matches to return a real composite DESDE code.
        exact_match = execute_query(
            """
            SELECT TRIM(desde_code) AS desde_code
            FROM desde_code
            WHERE UPPER(TRIM(desde_code)) = %s
            LIMIT 1
            """,
            (full_candidate.upper(),),
            fetch_one=True
        )
        if exact_match and exact_match.get('desde_code'):
            return jsonify({
                'desde_code': exact_match['desde_code'],
                'confidence': 'high',
                'reason': f"Exact composite match found: {exact_match['desde_code']}"
            })

        age_plus_base_match = execute_query(
            """
            SELECT TRIM(desde_code) AS desde_code
            FROM desde_code
            WHERE UPPER(TRIM(desde_code)) LIKE %s
              AND UPPER(TRIM(desde_code)) LIKE %s
            ORDER BY LENGTH(TRIM(desde_code)) ASC
            LIMIT 1
            """,
            (f"{age_group}-%", f"%-{base_code}%"),
            fetch_one=True
        )
        if age_plus_base_match and age_plus_base_match.get('desde_code'):
            return jsonify({
                'desde_code': age_plus_base_match['desde_code'],
                'confidence': 'medium',
                'reason': (
                    f"No exact composite match. Suggested age-specific match for {age_group} "
                    f"and base {base_code}."
                )
            })

        diagnostic_plus_base_match = execute_query(
            """
            SELECT TRIM(desde_code) AS desde_code
            FROM desde_code
            WHERE UPPER(TRIM(desde_code)) LIKE %s
              AND UPPER(TRIM(desde_code)) LIKE %s
            ORDER BY LENGTH(TRIM(desde_code)) ASC
            LIMIT 1
            """,
            (f"%-[{diagnostic_group}]-%", f"%-{base_code}%"),
            fetch_one=True
        )
        if diagnostic_plus_base_match and diagnostic_plus_base_match.get('desde_code'):
            return jsonify({
                'desde_code': diagnostic_plus_base_match['desde_code'],
                'confidence': 'medium',
                'reason': (
                    f"No exact age match. Suggested diagnostic-specific match for "
                    f"{diagnostic_group} and base {base_code}."
                )
            })

        base_only_match = execute_query(
            """
            SELECT TRIM(desde_code) AS desde_code
            FROM desde_code
            WHERE UPPER(TRIM(desde_code)) LIKE %s
            ORDER BY LENGTH(TRIM(desde_code)) ASC
            LIMIT 1
            """,
            (f"%-{base_code}%",),
            fetch_one=True
        )
        if base_only_match and base_only_match.get('desde_code'):
            return jsonify({
                'desde_code': base_only_match['desde_code'],
                'confidence': 'low',
                'reason': f"Only base code match found for {base_code}."
            })

        # Final fallback when DB does not contain composite variants for this base
        return jsonify({
            'desde_code': full_candidate,
            'confidence': 'low',
            'reason': (
                f"No stored composite DESDE code matched. Returning generated candidate "
                f"from age group, diagnostic group, and base classification."
            )
        })
    
    except Exception as e:
        print(f"Error in suggest_desde: {e}")
        import traceback
        traceback.print_exc()
        return jsonify({
            'error': str(e),
            'desde_code': 'Unknown',
            'confidence': 'low',
            'reason': 'Error occurred during classification'
        }), 500

# Admin endpoints
@app.route('/survey-responses', methods=['POST'])
@role_required('manager', 'admin')
def create_survey_response():
    """Persist a DESDE wizard submission in survey_response."""
    try:
        data = request.get_json(silent=True) or {}

        survey_info = data.get('surveyInfo') or {}
        organisation = data.get('organisation') or {}
        org_address = organisation.get('address') or {}
        service = data.get('service') or {}
        population = data.get('population') or {}
        characteristics = data.get('characteristics') or {}
        resources = data.get('resources') or {}
        access_funding = data.get('accessFunding') or {}
        qualitative = data.get('qualitative') or {}

        final_desde_code = (
            (data.get('desde_code') or data.get('final_desde_code') or '').strip() or None
        )

        def to_int_or_none(value):
            if value in (None, ''):
                return None
            try:
                return int(value)
            except (TypeError, ValueError):
                return None

        def to_bool_flag(value):
            return 1 if bool(value) else 0

        conn = get_db_connection()
        if not conn:
            return jsonify({'error': 'Database connection failed'}), 500

        cursor = conn.cursor(buffered=True)

        desde_id = None
        if final_desde_code:
            cursor.execute(
                "SELECT id_desde_code FROM desde_code WHERE desde_code = %s LIMIT 1",
                (final_desde_code,)
            )
            row = cursor.fetchone()
            if row:
                desde_id = row[0]

        cursor.execute(
            """
            INSERT INTO survey_response (
                survey_date,
                respondent_name, respondent_role, respondent_email, respondent_phone,
                organisation_name, organisation_type, org_building_name, org_street,
                org_town, org_state, org_postcode, org_country,
                service_name, service_description, primary_service_type,
                year_service_started, service_multi_location,
                targets_specific_condition, specific_condition, separate_by_age,
                overnight_accommodation, hospital_based, max_length_of_stay,
                level_of_support, staff_to_user_ratio, crisis_service, outreach_support,
                number_of_beds, number_of_places, secure_environment,
                primary_funding_source, referral_required, waiting_list,
                average_wait_time, telehealth_available,
                system_gaps, barriers_to_care, recent_system_changes, additional_comments,
                final_desde_code, id_desde_code, raw_payload
            )
            VALUES (
                %s, %s, %s, %s, %s,
                %s, %s, %s, %s, %s, %s, %s, %s,
                %s, %s, %s, %s, %s,
                %s, %s, %s,
                %s, %s, %s, %s, %s, %s, %s,
                %s, %s, %s,
                %s, %s, %s, %s, %s,
                %s, %s, %s, %s,
                %s, %s, %s
            )
            """,
            (
                survey_info.get('surveyDate') or None,
                survey_info.get('respondentName') or None,
                survey_info.get('respondentRole') or None,
                survey_info.get('respondentEmail') or None,
                survey_info.get('respondentPhone') or None,
                organisation.get('name') or None,
                organisation.get('type') or None,
                org_address.get('buildingName') or None,
                org_address.get('street') or None,
                org_address.get('town') or None,
                org_address.get('state') or None,
                org_address.get('postcode') or None,
                org_address.get('country') or None,
                service.get('name') or None,
                service.get('description') or None,
                service.get('primaryType') or None,
                to_int_or_none(service.get('yearStarted')),
                to_bool_flag(service.get('multiLocation')),
                to_bool_flag(population.get('targetsSpecificCondition')),
                population.get('specificCondition') or None,
                to_bool_flag(population.get('separateByAge')),
                to_bool_flag(characteristics.get('overnightAccommodation')),
                to_bool_flag(characteristics.get('hospitalBased')),
                characteristics.get('maxLengthOfStay') or None,
                characteristics.get('levelOfSupport') or None,
                characteristics.get('staffToUserRatio') or None,
                to_bool_flag(characteristics.get('crisisService')),
                to_bool_flag(characteristics.get('outreachSupport')),
                to_int_or_none(resources.get('beds')),
                to_int_or_none(resources.get('places')),
                to_bool_flag(resources.get('secureEnvironment')),
                access_funding.get('primaryFundingSource') or None,
                to_bool_flag(access_funding.get('referralRequired')),
                to_bool_flag(access_funding.get('waitingList')),
                access_funding.get('averageWaitTime') or None,
                to_bool_flag(access_funding.get('telehealthAvailable')),
                qualitative.get('systemGaps') or None,
                qualitative.get('barriersToCare') or None,
                qualitative.get('recentSystemChanges') or None,
                qualitative.get('additionalComments') or None,
                final_desde_code,
                desde_id,
                json.dumps(data, ensure_ascii=False),
            )
        )

        survey_response_id = cursor.lastrowid
        conn.commit()
        cursor.close()
        conn.close()

        return jsonify({
            'message': 'Survey response saved successfully',
            'id_survey_response': survey_response_id,
            'id_desde_code': desde_id,
        }), 201

    except Exception as e:
        print(f"Error in create_survey_response: {e}")
        import traceback
        traceback.print_exc()
        try:
            if 'conn' in locals() and conn:
                conn.rollback()
                conn.close()
        except Exception:
            pass
        return jsonify({'error': str(e)}), 500

@app.route('/services', methods=['POST'])
@role_required('manager', 'admin')
def add_service():
    """
    Add a new service (Admin only)
    
    Expected JSON payload (all optional except service_name and service_type, but recommended):
    {
        "service_name": "...",   # required
        "address": "...",
        "phone": "...",
        "city": "...",
        "region": "...",
        "country": "...",
        "sector": "Health|Social|Education|Justice|Others",
        "service_type": "...",   # required
        "age_group": "AX|CX|GX|OX|...",   # DESDE age code
        "desde_code": "...",     # full DESDE code string
        "beds": 0,
        "places": 0,
        "capacity": 0,
        "latitude": 0.0,      # optional
        "longitude": 0.0      # optional
    }
    """
    try:
        data = request.get_json(silent=True) or {}
        
        required_fields = ['service_name', 'service_type']
        missing = [f for f in required_fields if not data.get(f)]
        if missing:
            return jsonify({
                'error': 'Missing required fields',
                'missing': missing
            }), 400

        service_name = data.get('service_name').strip()
        service_type = data.get('service_type').strip()
        city = (data.get('city') or '').strip() or None
        region_name = (data.get('region') or '').strip() or None
        country_name = (data.get('country') or '').strip() or None
        address = (data.get('address') or '').strip() or None
        phone = (data.get('phone') or '').strip() or None
        sector_name = (data.get('sector') or '').strip() or None
        age_code = (data.get('age_group') or '').strip() or None
        desde_code_value = (data.get('desde_code') or '').strip() or None
        beds = int(data.get('beds') or 0)
        places = int(data.get('places') or 0)
        capacity = int(data.get('capacity') or 0)
        latitude = data.get('latitude')
        longitude = data.get('longitude')
        geocode_source = (data.get('geocode_source') or '').strip() or None

        try:
            latitude = float(latitude) if latitude not in (None, '') else None
        except (TypeError, ValueError):
            latitude = None
        try:
            longitude = float(longitude) if longitude not in (None, '') else None
        except (TypeError, ValueError):
            longitude = None
        if geocode_source is None and latitude is not None and longitude is not None:
            geocode_source = 'submitted'

        conn = get_db_connection()
        if not conn:
            return jsonify({'error': 'Database connection failed'}), 500
        
        # Use buffered cursor to avoid "Unread result found" when reusing connection
        cursor = conn.cursor(buffered=True)

        # 1) Ensure continent / country / region / municipality / census_tract
        # Default continent / country if not provided
        if not country_name:
            country_name = 'Spain'
        if not region_name:
            region_name = 'Basque Country'
        if not city:
            city = 'Unknown'

        # Continent
        cursor.execute("SELECT id_continent FROM continent WHERE continent = %s", ('Europe',))
        row = cursor.fetchone()
        if row:
            continent_id = row[0]
        else:
            cursor.execute("INSERT INTO continent (continent) VALUES (%s)", ('Europe',))
            continent_id = cursor.lastrowid

        # Country
        cursor.execute("SELECT id_country FROM country WHERE country = %s", (country_name,))
        row = cursor.fetchone()
        if row:
            country_id = row[0]
        else:
            cursor.execute(
                "INSERT INTO country (id_continent, country) VALUES (%s, %s)",
                (continent_id, country_name)
            )
            country_id = cursor.lastrowid

        # Region
        cursor.execute("SELECT id_region FROM region WHERE region = %s", (region_name,))
        row = cursor.fetchone()
        if row:
            region_id = row[0]
        else:
            cursor.execute(
                "INSERT INTO region (id_country, region) VALUES (%s, %s)",
                (country_id, region_name)
            )
            region_id = cursor.lastrowid

        # Municipality
        cursor.execute(
            "SELECT id_municipality FROM municipality WHERE municipality = %s AND id_region = %s",
            (city, region_id)
        )
        row = cursor.fetchone()
        if row:
            municipality_id = row[0]
        else:
            cursor.execute(
                "INSERT INTO municipality (id_region, municipality) VALUES (%s, %s)",
                (region_id, city)
            )
            municipality_id = cursor.lastrowid

        # Census tract (create a generic one if none exist for this municipality)
        cursor.execute(
            "SELECT id_census_tract FROM census_tract WHERE id_municipality = %s LIMIT 1",
            (municipality_id,)
        )
        row = cursor.fetchone()
        if row:
            census_tract_id = row[0]
        else:
            cursor.execute(
                "INSERT INTO census_tract (id_municipality, census_tract) VALUES (%s, %s)",
                (municipality_id, f"{city} - generic tract")
            )
            census_tract_id = cursor.lastrowid

        # 2) Create MTC entry with contact/location fields for map plotting.
        cursor.execute(
            """
            INSERT INTO mtc (
                id_census_tract, mtc, type, year, address, phone,
                latitude, longitude, geocode_source, geocode_updated_at
            )
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
            """,
            (
                census_tract_id,
                service_name,
                service_type,
                2021,
                address,
                phone,
                latitude,
                longitude,
                geocode_source,
                datetime.utcnow() if (latitude is not None and longitude is not None) else None
            )
        )
        mtc_id = cursor.lastrowid

        # 3) Ensure client_age (age group)
        age_id = None
        if age_code:
            cursor.execute(
                "SELECT id_client_age FROM client_age WHERE client_age_code = %s",
                (age_code,)
            )
            row = cursor.fetchone()
            if row:
                age_id = row[0]
        if age_id is None:
            # Fallback to a generic adult group if available
            cursor.execute(
                "SELECT id_client_age FROM client_age WHERE client_age_code = %s",
                ('AX',)
            )
            row = cursor.fetchone()
            age_id = row[0] if row else None

        if age_id is None:
            return jsonify({'error': 'Could not resolve age group'}), 400

        # 4) Ensure diagnostic_group (use 'UNK' as default)
        cursor.execute(
            "SELECT id_diagnostic_group FROM diagnostic_group WHERE diagnostic_group_code = %s",
            ('UNK',)
        )
        row = cursor.fetchone()
        if row:
            diag_id = row[0]
        else:
            cursor.execute(
                "INSERT INTO diagnostic_group (diagnostic_group, diagnostic_group_code) VALUES (%s, %s)",
                ('Unknown diagnostic group', 'UNK')
            )
            diag_id = cursor.lastrowid

        # 5) Ensure DESDE code
        if not desde_code_value:
            return jsonify({'error': 'DESDE code is required to add a service'}), 400

        cursor.execute(
            "SELECT id_desde_code FROM desde_code WHERE desde_code = %s",
            (desde_code_value,)
        )
        row = cursor.fetchone()
        if row:
            desde_id = row[0]
        else:
            cursor.execute(
                "INSERT INTO desde_code (desde_code) VALUES (%s)",
                (desde_code_value,)
            )
            desde_id = cursor.lastrowid

        # 6) Ensure DESDE group (use 'Standard' as a generic fallback group)
        cursor.execute(
            "SELECT id_bsic_priority FROM bsic_priority WHERE bsic_priority = %s",
            ('Standard',)
        )
        row = cursor.fetchone()
        if row:
            bsic_priority_id = row[0]
        else:
            cursor.execute(
                "INSERT INTO bsic_priority (bsic_priority) VALUES (%s)",
                ('Standard',)
            )
            bsic_priority_id = cursor.lastrowid

        # 7) Create BSIC entry
        cursor.execute(
            """
            INSERT INTO bsic (id_mtc, id_client_age, id_diagnostic_group, id_bsic_priority, desde_code)
            VALUES (%s, %s, %s, %s, %s)
            """,
            (mtc_id, age_id, diag_id, bsic_priority_id, desde_id)
        )
        bsic_id = cursor.lastrowid

        # 8) Resources
        if beds or places or capacity:
            users = capacity or beds + places
            cursor.execute(
                """
                INSERT INTO resources (id_bsic, beds, places, users)
                VALUES (%s, %s, %s, %s)
                """,
                (bsic_id, beds or None, places or None, users or None)
            )

        # 9) Sector mapping
        if sector_name:
            cursor.execute(
                "SELECT id_sector_type FROM sector_type WHERE sector_name = %s",
                (sector_name,)
            )
            row = cursor.fetchone()
            if row:
                sector_type_id = row[0]
                cursor.execute(
                    """
                    INSERT INTO bsic_sector (id_bsic, id_sector_type)
                    VALUES (%s, %s)
                    """,
                    (bsic_id, sector_type_id)
                )

        conn.commit()
        cursor.close()
        conn.close()

        return jsonify({
            'message': 'Service added successfully',
            'id_bsic': bsic_id,
            'id_mtc': mtc_id
        }), 201

    except Exception as e:
        print(f"Error in add_service: {e}")
        import traceback
        traceback.print_exc()
        try:
            if 'conn' in locals() and conn:
                conn.rollback()
                conn.close()
        except:
            pass
        return jsonify({'error': str(e)}), 500

@app.route('/service/<int:service_id>', methods=['PUT'])
@role_required('admin')
def update_service(service_id):
    """Update a service (Admin only)"""
    return jsonify({'message': 'Update service endpoint - to be implemented'}), 501

@app.route('/service/<int:service_id>', methods=['DELETE'])
@role_required('admin')
def delete_service(service_id):
    """Delete a service (Admin only)"""
    # This would require authentication in production
    try:
        conn = get_db_connection()
        if not conn:
            return jsonify({'error': 'Database connection failed'}), 500
        
        cursor = conn.cursor(buffered=True)
        
        # First, verify the service exists
        cursor.execute("SELECT id_bsic, id_mtc FROM bsic WHERE id_bsic = %s", (service_id,))
        service = cursor.fetchone()
        
        if not service:
            cursor.close()
            conn.close()
            return jsonify({'error': 'Service not found'}), 404
        
        id_bsic, id_mtc = service
        
        # Delete in order to respect foreign key constraints:
        # 1. Delete from bsic_staff (references bsic)
        cursor.execute("DELETE FROM bsic_staff WHERE id_bsic = %s", (id_bsic,))
        
        # 2. Delete from resources (references bsic)
        cursor.execute("DELETE FROM resources WHERE id_bsic = %s", (id_bsic,))
        
        # 3. Delete from bsic_sector (references bsic)
        cursor.execute("DELETE FROM bsic_sector WHERE id_bsic = %s", (id_bsic,))
        
        # 4. Delete from bsic (main service record)
        cursor.execute("DELETE FROM bsic WHERE id_bsic = %s", (id_bsic,))
        
        # 5. Check if mtc is used by other bsic records
        cursor.execute("SELECT COUNT(*) FROM bsic WHERE id_mtc = %s", (id_mtc,))
        remaining_bsic_count = cursor.fetchone()[0]
        
        # Note: We don't delete mtc automatically as it might be used by other services
        # or might have other relationships. If needed, mtc cleanup can be done separately.
        
        conn.commit()
        cursor.close()
        conn.close()
        
        return jsonify({
            'message': 'Service deleted successfully',
            'id_bsic': id_bsic,
            'id_mtc': id_mtc,
            'mtc_still_in_use': remaining_bsic_count > 0
        }), 200
        
    except Error as e:
        print(f"MySQL Error in delete_service: {e}")
        try:
            if 'conn' in locals() and conn:
                conn.rollback()
                if 'cursor' in locals() and cursor:
                    cursor.close()
                conn.close()
        except:
            pass
        return jsonify({'error': f'Database error: {str(e)}'}), 500
    except Exception as e:
        print(f"Error in delete_service: {e}")
        import traceback
        traceback.print_exc()
        try:
            if 'conn' in locals() and conn:
                conn.rollback()
                if 'cursor' in locals() and cursor:
                    cursor.close()
                conn.close()
        except:
            pass
        return jsonify({'error': f'Server error: {str(e)}'}), 500

@app.route('/test-connection', methods=['GET'])
def test_connection():
    """Test database connection"""
    try:
        conn = get_db_connection()
        if not conn:
            return jsonify({
                'status': 'failed',
                'error': 'Could not establish database connection',
                'config': {
                    'host': DB_CONFIG['host'],
                    'user': DB_CONFIG['user'],
                    'database': DB_CONFIG['database']
                }
            }), 500
        
        # Test query
        cursor = conn.cursor()
        cursor.execute("SELECT COUNT(*) as count FROM bsic")
        result = cursor.fetchone()
        count = result[0] if result else 0
        
        cursor.close()
        conn.close()
        
        return jsonify({
            'status': 'success',
            'message': 'Database connection successful',
            'bsic_count': count,
            'database': DB_CONFIG['database']
        })
    except Exception as e:
        return jsonify({
            'status': 'error',
            'error': str(e)
        }), 500

@app.route('/', methods=['GET'])
def index():
    """API information"""
    return jsonify({
        'name': 'Mental Health Services API',
        'version': '1.0',
        'database': 'glocal_db2',
        'endpoints': {
            'GET /test-connection': 'Test database connection',
            'GET /services': 'Get all services',
            'GET /service/<id>': 'Get service details',
            'GET /filters': 'Get filter options',
            'GET /analytics': 'Get analytics data',
            'GET /status': 'Get statistics'
        }
    })


@app.route('/app', methods=['GET'])
def serve_frontend_index():
    """Redirect to trailing-slash app URL so relative assets resolve correctly."""
    return redirect('/app/')


@app.route('/app/', methods=['GET'])
def serve_frontend_index_slash():
    """Serve the dashboard UI from the backend host (same-origin sessions)."""
    return send_from_directory(BASE_DIR, 'index.html')


@app.route('/app/<path:filename>', methods=['GET'])
def serve_frontend_asset(filename):
    """Serve frontend files needed by the dashboard from backend host."""
    safe_extensions = (
        '.html', '.css', '.js', '.json',
        '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico',
        '.map', '.woff', '.woff2', '.ttf'
    )
    if '..' in filename or filename.startswith('/'):
        abort(404)
    if not filename.endswith(safe_extensions):
        abort(404)
    filepath = os.path.join(BASE_DIR, filename)
    if not os.path.isfile(filepath):
        abort(404)
    return send_from_directory(BASE_DIR, filename)

if __name__ == '__main__':
    print("Starting Flask server...")
    print("API will be available at http://localhost:5001")
    print("Make sure MySQL database 'glocal_db2' is running and accessible")
    app.run(debug=True, use_reloader=False, host='0.0.0.0', port=5001)
