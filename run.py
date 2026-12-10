"""
Simple script to run the Flask API server
"""

from api import app

if __name__ == '__main__':
    print("=" * 50)
    print("Mental Health Services API Server")
    print("=" * 50)
    print("Starting server on http://localhost:5001")
    print("Press CTRL+C to stop the server")
    print("=" * 50)
    app.run(debug=True, host='0.0.0.0', port=5001)
