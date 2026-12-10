#!/usr/bin/env python3
"""
Test script to verify database connection
Run this to diagnose connection issues
"""

import sys
from api import get_db_connection, execute_query, DB_CONFIG

print("=" * 60)
print("Database Connection Diagnostic Test")
print("=" * 60)
print(f"\nConfiguration:")
print(f"  Host: {DB_CONFIG['host']}")
print(f"  User: {DB_CONFIG['user']}")
print(f"  Database: {DB_CONFIG['database']}")
print(f"  Password: {'(empty)' if not DB_CONFIG['password'] else '(set)'}")

print("\n" + "-" * 60)
print("Test 1: Basic Connection")
print("-" * 60)
conn = get_db_connection()
if conn:
    print("✓ Connection successful!")
    conn.close()
else:
    print("✗ Connection failed!")
    print("\nPlease check:")
    print("  1. MySQL server is running")
    print("  2. Database 'glocal_db2' exists")
    print("  3. User 'root' has access")
    sys.exit(1)

print("\n" + "-" * 60)
print("Test 2: Simple Query")
print("-" * 60)
result = execute_query("SELECT COUNT(*) as count FROM bsic", fetch_one=True)
if result:
    count = result.get('count', 0)
    print(f"✓ Query successful! Found {count} services in bsic table")
else:
    print("✗ Query failed!")
    sys.exit(1)

print("\n" + "-" * 60)
print("Test 3: Sample Service Data")
print("-" * 60)
result = execute_query("""
    SELECT b.id_bsic, m.mtc as service_name 
    FROM bsic b 
    LEFT JOIN mtc m ON b.id_mtc = m.id_mtc 
    LIMIT 3
""")
if result:
    print("✓ Complex query successful!")
    for row in result:
        print(f"  - ID: {row.get('id_bsic')}, Name: {row.get('service_name', 'N/A')}")
else:
    print("✗ Complex query failed!")

print("\n" + "=" * 60)
print("All tests passed! Database connection is working.")
print("=" * 60)
print("\nIf Flask API still shows errors, try:")
print("  1. Restart the Flask server: python run.py")
print("  2. Clear browser cache")
print("  3. Check Flask server terminal for error messages")
