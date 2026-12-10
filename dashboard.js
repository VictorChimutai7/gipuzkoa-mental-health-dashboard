// Dashboard JavaScript - Mental Health Services Intelligence Dashboard

function resolveApiBase() {
    if (window.location.protocol === 'file:') {
        return 'http://localhost:5001';
    }
    const host = window.location.hostname || 'localhost';
    return `http://${host}:5001`;
}

const API_BASE = resolveApiBase();
let currentUser = null;
let currentRole = null;
let allServices = [];
let filteredServices = [];
let currentPage = 1;
let itemsPerPage = 20;
let currentSort = { column: null, direction: 'asc' };
let currentFilters = {};
let filtersCache = null;
const MANAGER_APPROVAL_POLL_INTERVAL_MS = 4000;
let managerApprovalPolling = false;

// Catchment polygons (CSM areas) cache + layers for dashboard maps
let CATCHMENT_GEOJSON_CACHE = null;
let dashboardCatchmentLayer = null;
let analyticsCatchmentLayer = null;

async function getCatchmentGeoJSON() {
    if (CATCHMENT_GEOJSON_CACHE) return CATCHMENT_GEOJSON_CACHE;
    try {
        const resp = await fetch(`${API_BASE}/catchment_areas`, { credentials: 'include' });
        if (!resp.ok) {
            console.warn('Failed to load catchment areas:', resp.status);
            return null;
        }
        CATCHMENT_GEOJSON_CACHE = await resp.json();
        return CATCHMENT_GEOJSON_CACHE;
    } catch (e) {
        console.warn('Error loading catchment areas:', e);
        return null;
    }
}

async function addCatchmentPolygonsToMap(mapInstance, which) {
    const geojson = await getCatchmentGeoJSON();
    if (!geojson || !geojson.features || geojson.features.length === 0) return;

    // Remove existing layer if present
    if (which === 'dashboard' && dashboardCatchmentLayer) {
        mapInstance.removeLayer(dashboardCatchmentLayer);
        dashboardCatchmentLayer = null;
    }
    if (which === 'analytics' && analyticsCatchmentLayer) {
        mapInstance.removeLayer(analyticsCatchmentLayer);
        analyticsCatchmentLayer = null;
    }

    const layer = L.geoJSON(geojson, {
        style: () => ({
            color: '#1f4e79',
            weight: 2,
            fillColor: '#4f81bd',
            fillOpacity: 0.35,
            opacity: 0.9
        }),
        onEachFeature: (feature, l) => {
            const name = feature?.properties?.CSM;
            if (name) {
                l.bindTooltip(name, {
                    permanent: false,
                    direction: 'center',
                    className: 'csm-tooltip'
                });
            }
        }
    }).addTo(mapInstance);

    // Ensure polygons sit under markers
    layer.bringToBack();

    if (which === 'dashboard') dashboardCatchmentLayer = layer;
    if (which === 'analytics') analyticsCatchmentLayer = layer;
}

// City coordinates lookup for Basque Country (Gipuzkoa region)
// This will be merged with shapefile coordinates on load
let CITY_COORDINATES = {
    'Donostia': [43.3183, -2.0082],
    'San Sebastián': [43.3183, -2.0082],
    'Donostia / San Sebastián': [43.3183, -2.0082],
    'Irun': [43.3381, -1.7894],
    'Errenteria': [43.3125, -1.9014],
    'Hernani': [43.2667, -1.9833],
    'Tolosa': [43.1333, -2.0667],
    'Eibar': [43.1833, -2.4667],
    'Zarautz': [43.2833, -2.1667],
    'Ondarroa': [43.3167, -2.4167],
    'Hondarribia': [43.3667, -1.8000],
    'Pasaia': [43.3167, -1.9167],
    'Azpeitia': [43.1833, -2.2667],
    'Azkoitia': [43.1833, -2.3167],
    'Bergara': [43.1167, -2.4167],
    'Mondragón': [43.0667, -2.4833],
    'Arrasate': [43.0667, -2.4833],
    'Arrasate/Mondragón': [43.0667, -2.4833],
    'Oñati': [43.0333, -2.4167],
    'Beasain': [43.0500, -2.2000],
    'Zumarraga': [43.0833, -2.3167],
    'Legazpi': [43.0500, -2.3333],
    'Ordizia': [43.0500, -2.1833],
    'Villabona': [43.1833, -2.0500],
    'Andoain': [43.2167, -2.0167],
    'Lasarte-Oria': [43.2667, -2.0167],
    'Usurbil': [43.2833, -2.0500],
    'Zumaia': [43.3000, -2.2500],
    'Getaria': [43.3000, -2.2000],
    'Zestoa': [43.2333, -2.2667],
    'Asteasu': [43.2000, -2.1000],
    'Aia': [43.2333, -2.1500],
    'Oiartzun': [43.3000, -1.8667],
    'Lezo': [43.3167, -1.9000],
    'Renteria': [43.3125, -1.9014]
};

// Load shapefile coordinates from JSON
async function loadShapefileCoordinates() {
    try {
        // Load from Flask server to avoid CORS issues with file:// protocol
        const response = await fetch(`${API_BASE}/csm_coordinates.json`);
        if (response.ok) {
            const csmCoords = await response.json();
            // Merge shapefile coordinates into CITY_COORDINATES
            // Shapefile uses format: { "CITY": { "lat": ..., "lng": ... } }
            for (const [key, value] of Object.entries(csmCoords)) {
                if (value.lat && value.lng) {
                    // Add both uppercase and original case
                    CITY_COORDINATES[key.toUpperCase()] = [value.lat, value.lng];
                    CITY_COORDINATES[key] = [value.lat, value.lng];
                    // Also add common variations
                    if (key.includes('DONOSTIA')) {
                        CITY_COORDINATES['Donostia'] = [value.lat, value.lng];
                        CITY_COORDINATES['San Sebastián'] = [value.lat, value.lng];
                    }
                }
            }
            console.log('Loaded shapefile coordinates:', Object.keys(csmCoords).length, 'catchment areas');
        }
    } catch (error) {
        console.warn('Could not load shapefile coordinates:', error);
    }
}

// Get coordinates for a service based on city name or fallback
// Returns null if no valid coordinates can be determined (to skip marker)
function getServiceCoordinates(service) {
    // Priority 1: If service has explicit coordinates from database geometry, use them
    if (service.latitude && service.longitude) {
        const lat = parseFloat(service.latitude);
        const lng = parseFloat(service.longitude);
        // Validate coordinates are in reasonable range for Gipuzkoa
        if (lat >= 43.0 && lat <= 43.5 && lng >= -2.6 && lng <= -1.7) {
            return [lat, lng];
        }
    }
    
    // Priority 2: Try to match city name to known coordinates
    const city = (service.city || '').trim();
    if (city) {
        // Try exact match
        if (CITY_COORDINATES[city]) {
            return CITY_COORDINATES[city];
        }
        // Try uppercase
        if (CITY_COORDINATES[city.toUpperCase()]) {
            return CITY_COORDINATES[city.toUpperCase()];
        }
        // Try matching CSM names (catchment areas from shapefile)
        for (const [key, coords] of Object.entries(CITY_COORDINATES)) {
            if (key.toUpperCase().includes(city.toUpperCase()) || 
                city.toUpperCase().includes(key.toUpperCase().replace('CSM ', ''))) {
                return coords;
            }
        }
        // Try partial matches (e.g., "Donostia / San Sebastián" -> "Donostia")
        const cityParts = city.split(/[\/,]/).map(s => s.trim());
        for (const part of cityParts) {
            if (CITY_COORDINATES[part]) {
                return CITY_COORDINATES[part];
            }
            if (CITY_COORDINATES[part.toUpperCase()]) {
                return CITY_COORDINATES[part.toUpperCase()];
            }
        }
    }
    
    // Priority 3: Try service name matching
    const serviceName = (service.service_name || '').trim();
    if (serviceName) {
        for (const [key, coords] of Object.entries(CITY_COORDINATES)) {
            if (serviceName.toUpperCase().includes(key.toUpperCase().replace('CSM ', ''))) {
                return coords;
            }
        }
    }
    
    // No valid coordinates found - return null to skip this marker
    console.warn(`No valid coordinates for service: ${service.service_name || service.id} (city: ${city})`);
    return null;
}

async function fetchAuthState() {
    try {
        const response = await fetch(`${API_BASE}/auth/me`, {
            credentials: 'include'
        });
        if (!response.ok) {
            return { authenticated: false };
        }
        return await response.json();
    } catch (error) {
        console.warn('Unable to fetch auth state:', error);
        return { authenticated: false };
    }
}

async function ensureVerifiedAccess(authPayload) {
    const role = (authPayload?.user?.role || '').toLowerCase();
    const requiresVerification = Boolean(authPayload?.verification_required);
    if (!requiresVerification || (role !== 'manager' && role !== 'admin')) {
        return { ok: true };
    }

    try {
        const req = await fetch(`${API_BASE}/auth/request-verification`, {
            method: 'POST',
            credentials: 'include'
        });
        const reqData = await req.json().catch(() => ({}));
        if (req.status === 401) {
            alert(
                'Session cookie was not persisted after login. Open the app via http://localhost (not file://), then login again.'
            );
            return { ok: false, reason: 'auth' };
        }
        if (req.status === 429) {
            const retryAfter = Number(reqData.retry_after_seconds || 0);
            const minutes = retryAfter > 0 ? Math.ceil(retryAfter / 60) : null;
            alert(
                minutes
                    ? `Too many verification requests. Try again in about ${minutes} minute(s).`
                    : 'Too many verification requests. Try again later.'
            );
            return { ok: false, reason: 'rate_limited', retryAfterSeconds: retryAfter };
        }
        if (!req.ok) {
            alert(reqData.error || 'Unable to request verification code.');
            return { ok: false, reason: 'request_failed' };
        }

        let message = 'Enter the verification code sent to your email.';
        if (reqData.dev_verification_token) {
            message += `\n\nDevelopment token: ${reqData.dev_verification_token}`;
        }
        const token = prompt(message);
        if (!token) {
            alert('Verification is required for manager/admin access.');
            return { ok: false, reason: 'cancelled' };
        }

        const verifyResp = await fetch(`${API_BASE}/auth/verify-email`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ token: token.trim() })
        });
        const verifyData = await verifyResp.json().catch(() => ({}));
        if (!verifyResp.ok) {
            alert(verifyData.error || 'Verification failed.');
            return { ok: false, reason: 'verify_failed' };
        }
        return { ok: true };
    } catch (error) {
        console.error('Verification flow failed:', error);
        alert('Could not complete verification flow.');
        return { ok: false, reason: 'exception' };
    }
}

async function ensureSessionEstablishedAfterLogin() {
    // Retry briefly to tolerate delayed cookie persistence in some browsers.
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const auth = await fetchAuthState();
        if (auth.authenticated) {
            return auth;
        }
        if (attempt < 2) {
            await new Promise(resolve => setTimeout(resolve, 250));
        }
    }
    alert(
        `Login succeeded but session cookie is unavailable. Open this app via http(s) on your host (current: ${window.location.origin}), not file://.`
    );
    return null;
}

// Initialize application
document.addEventListener('DOMContentLoaded', async () => {
    // Load shapefile coordinates first
    await loadShapefileCoordinates();

    // Prefer server session as auth source of truth.
    const auth = await fetchAuthState();
    if (auth.authenticated) {
        const verification = await ensureVerifiedAccess(auth);
        if (verification.ok) {
            currentUser = auth.user.username;
            currentRole = auth.user.role;
            localStorage.setItem('currentUser', currentUser);
            localStorage.setItem('currentRole', currentRole);
            showApp();
            updateAdminUI();
            updateUserProfile();
            loadInitialData();
        }
    } else {
        // Keep a guest session if user selected public mode before refresh.
        const savedRole = localStorage.getItem('currentRole');
        if (savedRole === 'public') {
            currentUser = localStorage.getItem('currentUser') || 'guest';
            currentRole = 'public';
            showApp();
            updateAdminUI();
            updateUserProfile();
            loadInitialData();
        } else {
            localStorage.removeItem('currentUser');
            localStorage.removeItem('currentRole');
        }
    }
    
    // Setup navigation
    setupNavigation();
    
    // Setup event listeners
    setupEventListeners();
    initializeManagerAccessForm();
});

function openManagerAccessForm() {
    const roleButtons = document.getElementById('roleLoginButtons');
    const managerForm = document.getElementById('managerAccessForm');
    setManagerApprovalSplash(false);
    if (roleButtons) roleButtons.style.display = 'none';
    if (managerForm) managerForm.style.display = 'flex';
    const emailInput = document.getElementById('managerEmail');
    if (emailInput) emailInput.focus();
}

function cancelManagerLogin() {
    managerApprovalPolling = false;
    const roleButtons = document.getElementById('roleLoginButtons');
    const managerForm = document.getElementById('managerAccessForm');
    setManagerApprovalSplash(false);
    if (managerForm) {
        managerForm.reset();
        managerForm.style.display = 'none';
        const submitButton = managerForm.querySelector('button[type="submit"]');
        if (submitButton) submitButton.disabled = false;
    }
    if (roleButtons) roleButtons.style.display = 'flex';
}

function setManagerApprovalSplash(
    visible,
    title = 'Loading...',
    message = 'Waiting for Admin approval...',
    state = 'loading'
) {
    const splash = document.getElementById('managerApprovalSplash');
    const titleNode = document.getElementById('approvalTitle');
    const messageNode = document.getElementById('approvalMessage');
    if (!splash) return;
    splash.style.display = visible ? 'flex' : 'none';
    splash.dataset.state = state;
    if (titleNode) titleNode.textContent = title;
    if (messageNode) messageNode.textContent = message;
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function requestManagerAccess(email, password, center) {
    const response = await fetch(`${API_BASE}/auth/manager/access`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email, password, center })
    });
    const payload = await response.json().catch(() => ({}));
    return { response, payload };
}

async function enterAppAfterManagerApproval(payload, email) {
    const auth = await ensureSessionEstablishedAfterLogin();
    if (!auth) return false;

    currentUser = auth.user?.username || payload.user?.username || email;
    currentRole = auth.user?.role || payload.user?.role || 'manager';
    localStorage.setItem('currentUser', currentUser);
    localStorage.setItem('currentRole', currentRole);

    showApp();
    updateAdminUI();
    updateUserProfile();
    loadInitialData();
    cancelManagerLogin();
    return true;
}

async function startManagerApprovalPolling(email, password, center) {
    managerApprovalPolling = true;
    while (managerApprovalPolling) {
        await sleep(MANAGER_APPROVAL_POLL_INTERVAL_MS);
        if (!managerApprovalPolling) {
            return;
        }

        try {
            const { response, payload } = await requestManagerAccess(email, password, center);
            if (response.ok && payload.authenticated) {
                setManagerApprovalSplash(
                    true,
                    'Approved!',
                    'Your account has been approved. Opening your dashboard...',
                    'approved'
                );
                await sleep(1100);
                await enterAppAfterManagerApproval(payload, email);
                managerApprovalPolling = false;
                return;
            }

            if (response.status === 202) {
                setManagerApprovalSplash(
                    true,
                    'Loading...',
                    payload.message || 'Waiting for Admin approval...'
                );
                continue;
            }

            managerApprovalPolling = false;
            setManagerApprovalSplash(false);
            alert(payload.error || 'Manager approval check failed.');
        } catch (error) {
            managerApprovalPolling = false;
            setManagerApprovalSplash(false);
            console.error('Error polling manager approval:', error);
            alert('Unable to verify approval status. Please try again.');
        }
    }
}

function initializeManagerAccessForm() {
    const managerForm = document.getElementById('managerAccessForm');
    if (!managerForm || managerForm.dataset.bound === 'true') {
        return;
    }
    managerForm.addEventListener('submit', async (event) => {
        event.preventDefault();
        const email = (document.getElementById('managerEmail')?.value || '').trim();
        const password = document.getElementById('managerPassword')?.value || '';
        const center = '';
        if (!email || !password) {
            alert('Username/email and password are required.');
            return;
        }

        const submitButton = managerForm.querySelector('button[type="submit"]');
        if (submitButton) submitButton.disabled = true;
        try {
            setManagerApprovalSplash(true, 'Loading...', 'Submitting request...');
            const { response, payload } = await requestManagerAccess(email, password, center);

            if (response.status === 202) {
                setManagerApprovalSplash(
                    true,
                    'Loading...',
                    payload.message || 'Waiting for Admin approval...'
                );
                startManagerApprovalPolling(email, password, center);
                return;
            }
            if (!response.ok) {
                setManagerApprovalSplash(false);
                alert(payload.error || 'Manager access request failed.');
                return;
            }
            if (!payload.authenticated) {
                setManagerApprovalSplash(
                    true,
                    'Loading...',
                    payload.message || 'Waiting for Admin approval...'
                );
                startManagerApprovalPolling(email, password, center);
                return;
            }

            setManagerApprovalSplash(
                true,
                'Approved!',
                'Your account has been approved. Opening your dashboard...',
                'approved'
            );
            await sleep(1100);
            await enterAppAfterManagerApproval(payload, email);
        } catch (error) {
            setManagerApprovalSplash(false);
            console.error('Error in manager access flow:', error);
            alert('Unable to process sign-in. Check the back-end server.');
        } finally {
            if (submitButton && !managerApprovalPolling) submitButton.disabled = false;
        }
    });
    managerForm.dataset.bound = 'true';
}

// Login function - integrates with Flask backend /login
async function login(role) {
    try {
        if (role === 'manager' || role === 'signin') {
            openManagerAccessForm();
            return;
        }
        alert('Use Sign In to authenticate with your credentials.');
    } catch (error) {
        console.error('Error during login:', error);
        alert('Unable to login. Please check the backend server.');
    }
}

// Guest/Public login - no backend authentication required
function loginAsGuest() {
    currentUser = 'guest';
    currentRole = 'public';
    
    localStorage.setItem('currentUser', currentUser);
    localStorage.setItem('currentRole', currentRole);
    
    showApp();
    updateAdminUI();
    updateUserProfile();
    loadInitialData();
}

// Update user profile in sidebar
function updateUserProfile() {
    const userName = document.getElementById('userName');
    const userRole = document.getElementById('userRole');
    const userAvatar = document.getElementById('userAvatar');
    
    if (userName) {
        userName.textContent =
            currentRole === 'admin'
                ? 'Administrator'
                : currentRole === 'manager'
                    ? 'Service Manager'
                    : 'Guest';
    }
    if (userRole) {
        userRole.textContent =
            currentRole === 'admin'
                ? 'Admin Access'
                : currentRole === 'manager'
                    ? 'Manager Access'
                    : 'Public Viewer';
    }
    if (userAvatar) {
        userAvatar.textContent =
            currentRole === 'admin'
                ? 'A'
                : currentRole === 'manager'
                    ? 'M'
                    : 'P';
    }
}

// Update admin UI visibility
function updateAdminUI() {
    const isAdmin = currentRole === 'admin';
    const adminElements = document.querySelectorAll('.admin-only-btn, #adminActionsRow, #adminModalActions');
    adminElements.forEach(el => {
        if (el) el.style.display = isAdmin ? 'block' : 'none';
    });
    
    // Update action buttons based on selection
    updateAdminActionButtons();
}

// Select a service row
function selectServiceRow(serviceId, serviceName) {
    // Toggle selection - if same service clicked, deselect
    if (selectedServiceId === serviceId) {
        selectedServiceId = null;
        selectedServiceName = null;
    } else {
        selectedServiceId = serviceId;
        selectedServiceName = serviceName;
    }
    
    // Re-render table to update selection highlight
    renderServicesTable();
}

// Update admin action buttons visibility
function updateAdminActionButtons() {
    const adminRow = document.getElementById('adminActionsRow');
    if (adminRow && currentRole === 'admin') {
        adminRow.style.display = selectedServiceId ? 'table-row' : 'none';
    }
}

// Logout function
function logout() {
    // Clear backend session
    fetch(`${API_BASE}/logout`, {
        method: 'POST',
        credentials: 'include'
    }).then(async (response) => {
        const payload = await response.json().catch(() => ({}));
        return payload;
    }).catch(() => {
        // Ignore network errors on logout
        return {};
    }).finally(() => {
        currentUser = null;
        currentRole = null;
        localStorage.removeItem('currentUser');
        localStorage.removeItem('currentRole');
        
        document.getElementById('app').style.display = 'none';
        document.getElementById('loginModal').style.display = 'block';
    }).then((payload) => {
        if (payload?.logout_url) {
            window.location.href = payload.logout_url;
        }
    });
}

// Show application
function showApp() {
    const loginModal = document.getElementById('loginModal');
    const app = document.getElementById('app');
    if (loginModal) loginModal.style.display = 'none';
    if (app) app.style.display = 'flex';
}

// Setup navigation
function setupNavigation() {
    const navItems = document.querySelectorAll('.nav-item[data-page]');
    navItems.forEach(item => {
        item.addEventListener('click', (e) => {
            e.preventDefault();
            const page = item.getAttribute('data-page');
            
            if (page === 'map') {
                window.location.href = 'map.html';
                return;
            }
            
            // Update active nav item
            navItems.forEach(nav => nav.classList.remove('active'));
            item.classList.add('active');
            
            // Show corresponding page
            document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
            const targetPage = document.getElementById(`${page}Page`);
            if (targetPage) {
                targetPage.classList.add('active');
                
                // Load data for specific pages
                if (page === 'services') {
                    loadServices();
                } else if (page === 'analytics') {
                    setTimeout(() => initAnalyticsPage(), 120);
                } else if (page === 'dashboard') {
                    initDashboardMap();
                    refreshDashboardMapSize();
                }
            }
        });
    });
}

// Setup event listeners
function setupEventListeners() {
    // Hamburger menu toggle
    const hamburgerBtn = document.getElementById('hamburgerBtn');
    if (hamburgerBtn) {
        hamburgerBtn.addEventListener('click', toggleSidebar);
    }
    
    // Stats panel toggle
    const statsToggleBtn = document.getElementById('statsToggleBtn');
    if (statsToggleBtn) {
        statsToggleBtn.addEventListener('click', toggleStatsPanel);
    }
    
    // Close sidebar when clicking outside on mobile (handled by backdrop)
    
    // Search input
    const searchInput = document.getElementById('searchInput');
    if (searchInput) {
        searchInput.addEventListener('input', debounce(handleSearch, 300));
    }
    
    // Filter dropdowns
    const filterSelects = document.querySelectorAll('.filter-select');
    filterSelects.forEach(select => {
        if (select.id === 'analyticsServiceSelect') return;
        select.addEventListener('change', handleFilterChange);
    });

    const analyticsServiceSelect = document.getElementById('analyticsServiceSelect');
    if (analyticsServiceSelect) {
        analyticsServiceSelect.addEventListener('change', (event) => {
            const serviceId = event.target.value;
            if (!serviceId) {
                clearServiceSelection();
                return;
            }
            const service = allServices.find(s => String(s.id || s.id_bsic || s.id_mtc) === String(serviceId));
            if (service) {
                selectServiceForAnalytics(service);
            }
        });
    }

    const analyticsResetBtn = document.getElementById('analyticsResetBtn');
    if (analyticsResetBtn) {
        analyticsResetBtn.addEventListener('click', clearServiceSelection);
    }
    
    // Header icon buttons
    document.getElementById('filterBtn')?.addEventListener('click', () => {
        document.getElementById('servicesPage').classList.add('active');
        document.querySelectorAll('.page').forEach(p => {
            if (p.id !== 'servicesPage') p.classList.remove('active');
        });
    });
    
    document.getElementById('analyticsBtn')?.addEventListener('click', () => {
        document.getElementById('analyticsPage').classList.add('active');
        document.querySelectorAll('.page').forEach(p => {
            if (p.id !== 'analyticsPage') p.classList.remove('active');
        });
        setTimeout(() => initAnalyticsPage(), 100);
    });
}

// Toggle sidebar
function toggleSidebar() {
    const sidebar = document.getElementById('sidebar');
    const mainContent = document.querySelector('.main-content');
    const hamburgerBtn = document.getElementById('hamburgerBtn');
    const statsPanel = document.querySelector('.stats-panel');
    const backdrop = document.getElementById('sidebarBackdrop');
    
    if (!sidebar || !mainContent || !hamburgerBtn) return;
    
    const isMobile = window.innerWidth <= 768;
    
    if (isMobile) {
        // On mobile, toggle expanded class
        const isExpanding = !sidebar.classList.contains('expanded');
        sidebar.classList.toggle('expanded');
        hamburgerBtn.classList.toggle('active');
        
        // Show/hide backdrop
        if (backdrop) {
            if (isExpanding) {
                backdrop.classList.add('active');
            } else {
                backdrop.classList.remove('active');
            }
        }
    } else {
        // On desktop, toggle collapsed class
        sidebar.classList.toggle('collapsed');
        mainContent.classList.toggle('sidebar-collapsed');
        hamburgerBtn.classList.toggle('active');
        
        if (statsPanel) {
            statsPanel.classList.toggle('sidebar-collapsed');
        }
    }

    refreshDashboardMapSize();
    
    // Update analytics sidebar if it exists
    const analyticsSidebar = document.querySelector('.analytics-sidebar');
    if (analyticsSidebar && analyticsMap) {
        // Analytics sidebar should adjust when main sidebar is toggled
        // This is handled by the main content margin change
    }
}

// Toggle stats panel
function toggleStatsPanel() {
    const statsPanel = document.getElementById('statsPanel');
    if (statsPanel) {
        statsPanel.classList.toggle('collapsed');
    }
}

// Close sidebar when backdrop is clicked
document.addEventListener('DOMContentLoaded', () => {
    const backdrop = document.getElementById('sidebarBackdrop');
    if (backdrop) {
        backdrop.addEventListener('click', () => {
            const sidebar = document.getElementById('sidebar');
            if (sidebar && sidebar.classList.contains('expanded')) {
                toggleSidebar();
            }
        });
    }
    
    // Handle window resize to adjust sidebar state
    let resizeTimer;
    window.addEventListener('resize', () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
            const sidebar = document.getElementById('sidebar');
            const mainContent = document.querySelector('.main-content');
            const hamburgerBtn = document.getElementById('hamburgerBtn');
            const backdrop = document.getElementById('sidebarBackdrop');
            
            if (!sidebar || !mainContent || !hamburgerBtn) return;
            
            const isMobile = window.innerWidth <= 768;
            
            if (isMobile) {
                // On mobile, remove collapsed class and use expanded
                sidebar.classList.remove('collapsed');
                mainContent.classList.remove('sidebar-collapsed');
                if (backdrop) backdrop.classList.remove('active');
            } else {
                // On desktop, remove expanded class
                sidebar.classList.remove('expanded');
                if (backdrop) backdrop.classList.remove('active');
            }
            refreshDashboardMapSize();
        }, 250);
    });
});

// Load initial data
async function loadInitialData() {
    try {
        await loadServices();
        await Promise.all([
            loadFilters(),
            loadStatistics(),
            loadAnalytics()
        ]);
        initDashboardMap();
    } catch (error) {
        console.error('Error loading initial data:', error);
    }
}

// Load services from API
async function loadServices() {
    try {
        const response = await fetch(`${API_BASE}/services`, {
            credentials: 'include'
        });
        
        if (!response.ok) {
            const errorData = await response.json().catch(() => ({}));
            throw new Error(errorData.error || `HTTP ${response.status}: Failed to fetch services`);
        }
        
        const data = await response.json();
        
        // Check if response is an error object
        if (data.error) {
            throw new Error(data.error);
        }
        
        allServices = Array.isArray(data) ? data : [];
        filteredServices = [...allServices];
        
        if (allServices.length === 0) {
            document.getElementById('servicesTableBody').innerHTML = 
                '<tr><td colspan="9" class="loading">No services found in database. Please ensure data has been imported.</td></tr>';
            return;
        }
        
        applyFilters();
        renderServicesTable();
        updatePagination();
        populateAnalyticsServiceDropdown();
        
        console.log(`Successfully loaded ${allServices.length} services`);
    } catch (error) {
        console.error('Error loading services:', error);
        const errorMsg = error.message || 'Unknown error occurred';
        document.getElementById('servicesTableBody').innerHTML = 
            `<tr><td colspan="9" class="loading" style="color: #e74c3c;">
                Error loading services: ${errorMsg}<br>
                <small>Please check: 1) Backend server is running on port 5001, 2) MySQL is running, 3) glocal_db2 database exists with data</small>
            </td></tr>`;
    }
}

// Load filters from API
async function loadFilters() {
    try {
        const response = await fetch(`${API_BASE}/filters`, {
            credentials: 'include'
        });
        if (!response.ok) throw new Error('Failed to fetch filters');
        
        const filters = await response.json();
        filtersCache = filters;
        
        // Populate filter dropdowns (in the new order)
        populateFilter('countryFilter', filters.countries || []);
        populateFilter('regionFilter', filters.regions || []);
        populateFilter('cityFilter', filters.cities || []);
        populateFilter('serviceTypeFilter', filters.service_types || []);
        populateFilter('sectorFilter', filters.sectors || []);
        // Capacity and Staff filters are already populated in HTML with ranges
        populateFilter('desdeFilter', filters.desde_codes || []);

        // Also populate admin Add/Edit form selects
        populateAdminFormFilters(filters);
    } catch (error) {
        console.error('Error loading filters:', error);
    }
}

// Populate filter dropdown
function populateFilter(filterId, options) {
    const select = document.getElementById(filterId);
    if (!select) return;
    
    // Keep the "All" option
    const allOption = select.options[0];
    select.innerHTML = '';
    select.appendChild(allOption);
    
    // Add options
    options.forEach(option => {
        const opt = document.createElement('option');
        opt.value = option.value || option;
        opt.textContent = option.label || option;
        select.appendChild(opt);
    });
}

// Populate admin Add/Edit Service form dropdowns
function populateAdminFormFilters(filters) {
    const sectors = filters.sectors || [];
    const ageGroups = filters.age_groups || [];

    const sectorSelect = document.getElementById('formSector');
    if (sectorSelect) {
        sectorSelect.innerHTML = '';
        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = 'Select sector';
        sectorSelect.appendChild(placeholder);

        sectors.forEach(s => {
            const opt = document.createElement('option');
            opt.value = s.value || s;
            opt.textContent = s.label || s;
            sectorSelect.appendChild(opt);
        });
    }

    const ageSelect = document.getElementById('formAgeGroup');
    if (ageSelect) {
        ageSelect.innerHTML = '';
        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = 'Select age group';
        ageSelect.appendChild(placeholder);

        ageGroups.forEach(a => {
            const opt = document.createElement('option');
            opt.value = a.value || a;
            opt.textContent = a.label || a;
            ageSelect.appendChild(opt);
        });
    }
}

// Handle search
function handleSearch(e) {
    const searchTerm = e.target.value.toLowerCase();
    currentFilters.search = searchTerm;
    updateSearchSuggestions(searchTerm);
    applyFilters();
    renderServicesTable();
    updatePagination();
}

// Handle filter change
function handleFilterChange(e) {
    const filterName = e.target.id.replace('Filter', '');
    currentFilters[filterName] = e.target.value;
    applyFilters();
    renderServicesTable();
    updatePagination();
    loadAnalytics(); // Update analytics when filters change
}

// Apply filters
function applyFilters() {
    filteredServices = allServices.filter(service => {
        // Search filter
        if (currentFilters.search) {
            const searchTerm = currentFilters.search.toLowerCase();
            const searchableText = [
                service.service_name || service.name || '',
                service.city || '',
                service.region || '',
                service.country || '',
                service.service_type || '',
                service.sector || '',
                service.desde_code || '',
                service.age_group || ''
            ].join(' ').toLowerCase();
            
            if (!searchableText.includes(searchTerm)) {
                return false;
            }
        }
        
        // Region filter
        if (currentFilters.region && service.region !== currentFilters.region) {
            return false;
        }
        
        // Country filter
        if (currentFilters.country && service.country !== currentFilters.country) {
            return false;
        }
        
        // City filter
        if (currentFilters.city && service.city !== currentFilters.city) {
            return false;
        }
        
        // Sector filter
        if (currentFilters.sector && service.sector !== currentFilters.sector) {
            return false;
        }
        
        // Service type filter
        if (currentFilters.serviceType && service.service_type !== currentFilters.serviceType) {
            return false;
        }
        
        // Capacity filter (range-based)
        if (currentFilters.capacity) {
            const capacity = service.capacity || 0;
            const range = currentFilters.capacity;
            if (range === '0-10' && (capacity < 0 || capacity > 10)) return false;
            if (range === '11-50' && (capacity < 11 || capacity > 50)) return false;
            if (range === '51-100' && (capacity < 51 || capacity > 100)) return false;
            if (range === '101-200' && (capacity < 101 || capacity > 200)) return false;
            if (range === '201+' && capacity < 201) return false;
        }
        
        // Staff filter (range-based)
        if (currentFilters.staff) {
            const staff = service.staff_count || service.staff || 0;
            const range = currentFilters.staff;
            if (range === '0-5' && (staff < 0 || staff > 5)) return false;
            if (range === '6-10' && (staff < 6 || staff > 10)) return false;
            if (range === '11-20' && (staff < 11 || staff > 20)) return false;
            if (range === '21-50' && (staff < 21 || staff > 50)) return false;
            if (range === '51+' && staff < 51) return false;
        }
        
        // DESDE filter
        if (currentFilters.desde && service.desde_code !== currentFilters.desde) {
            return false;
        }
        
        return true;
    });
    
    // Reset to first page when filters change
    currentPage = 1;
    
    // Update map if it exists
    if (dashboardMap) {
        loadServicesForDashboardMap();
    }

    populateAnalyticsServiceDropdown();
}

// Update search suggestions (typeahead)
function updateSearchSuggestions(searchTerm) {
    const container = document.getElementById('searchSuggestions');
    if (!container) return;
    
    container.innerHTML = '';
    
    if (!searchTerm) {
        container.style.display = 'none';
        return;
    }
    
    const term = searchTerm.toLowerCase();
    
    const matches = allServices
        .filter(service => {
            const text = [
                service.service_name || service.name || '',
                service.city || '',
                service.region || '',
                service.country || '',
                service.service_type || '',
                service.sector || '',
                service.desde_code || ''
            ].join(' ').toLowerCase();
            return text.includes(term);
        })
        .slice(0, 10);
    
    if (matches.length === 0) {
        container.style.display = 'none';
        return;
    }
    
    matches.forEach(service => {
        const item = document.createElement('div');
        item.className = 'search-suggestion-item';
        
        const title = document.createElement('div');
        title.className = 'search-suggestion-title';
        title.textContent = service.service_name || service.name || 'Unnamed service';
        
        const meta = document.createElement('div');
        meta.className = 'search-suggestion-meta';
        meta.textContent = [
            service.city || '',
            service.region || '',
            service.sector || ''
        ].filter(Boolean).join(' • ');
        
        item.appendChild(title);
        item.appendChild(meta);
        
        item.addEventListener('click', () => {
            const input = document.getElementById('searchInput');
            if (input) {
                input.value = service.service_name || service.name || '';
                currentFilters.search = (service.service_name || service.name || '').toLowerCase();
            }
            applyFilters();
            renderServicesTable();
            updatePagination();
            openServiceDetails(service.id || service.id_bsic || service.id_mtc);
            container.style.display = 'none';
        });
        
        container.appendChild(item);
    });
    
    container.style.display = 'block';
}

// Hide suggestions when clicking outside
document.addEventListener('click', (e) => {
    const suggestions = document.getElementById('searchSuggestions');
    const searchInput = document.getElementById('searchInput');
    if (!suggestions || !searchInput) return;
    
    if (!suggestions.contains(e.target) && e.target !== searchInput) {
        suggestions.style.display = 'none';
    }
});

// Render services table
function renderServicesTable() {
    const tbody = document.getElementById('servicesTableBody');
    if (!tbody) return;
    
    if (filteredServices.length === 0) {
        tbody.innerHTML = '<tr><td colspan="9" class="loading">No services found</td></tr>';
        return;
    }
    
    // Apply sorting
    const sortedServices = [...filteredServices];
    if (currentSort.column) {
        sortedServices.sort((a, b) => {
            // Handle staff column which might be staff_count or staff
            let aVal, bVal;
            if (currentSort.column === 'staff') {
                aVal = a.staff_count || a.staff || 0;
                bVal = b.staff_count || b.staff || 0;
            } else {
                aVal = a[currentSort.column] || '';
                bVal = b[currentSort.column] || '';
            }
            
            // Numeric comparison for capacity and staff
            if (currentSort.column === 'capacity' || currentSort.column === 'staff') {
                aVal = Number(aVal) || 0;
                bVal = Number(bVal) || 0;
                return currentSort.direction === 'asc' ? aVal - bVal : bVal - aVal;
            }
            
            // String comparison for other columns
            if (currentSort.direction === 'asc') {
                return aVal > bVal ? 1 : -1;
            } else {
                return aVal < bVal ? 1 : -1;
            }
        });
    }
    
    // Pagination
    const startIndex = (currentPage - 1) * itemsPerPage;
    const endIndex = startIndex + itemsPerPage;
    const paginatedServices = sortedServices.slice(startIndex, endIndex);
    
    tbody.innerHTML = paginatedServices.map(service => {
        const serviceId = service.id || service.id_bsic || service.id_mtc;
        const isSelected = selectedServiceId === serviceId;
        const rawServiceName = service.service_name || service.name || 'Service';
        const escapedServiceName = escapeHtml(rawServiceName);
        // Escape for JavaScript string (handle quotes and backslashes)
        const jsSafeName = rawServiceName.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '\\"');
        return `
            <tr class="${isSelected ? 'selected-row' : ''}" 
                onclick="selectServiceRow(${serviceId}, '${jsSafeName}')"
                ondblclick="openServiceDetails(${serviceId})"
                style="cursor: pointer;">
            <td>${escapeHtml(service.country || 'N/A')}</td>
            <td>${escapeHtml(service.region || 'N/A')}</td>
            <td>${escapeHtml(service.city || 'N/A')}</td>
            <td>${escapeHtml(service.service_type || 'N/A')}</td>
            <td>${escapeHtml(service.sector || 'N/A')}</td>
            <td>${service.capacity || 0}</td>
            <td>${service.staff_count || service.staff || 0}</td>
            <td>${escapeHtml(service.desde_code || 'N/A')}</td>
                <td>${escapedServiceName}</td>
        </tr>
        `;
    }).join('');
    
    // Show/hide admin action buttons based on selection
    updateAdminActionButtons();
}

// Sort table
function sortTable(column) {
    if (currentSort.column === column) {
        currentSort.direction = currentSort.direction === 'asc' ? 'desc' : 'asc';
    } else {
        currentSort.column = column;
        currentSort.direction = 'asc';
    }
    
    renderServicesTable();
}

// Update pagination
function updatePagination() {
    const totalItems = filteredServices.length;
    const startIndex = (currentPage - 1) * itemsPerPage + 1;
    const endIndex = Math.min(currentPage * itemsPerPage, totalItems);
    
    document.getElementById('paginationInfo').textContent = 
        `Showing ${startIndex}-${endIndex} of ${totalItems} services`;
    
    // Update page numbers
    const totalPages = Math.ceil(totalItems / itemsPerPage);
    const pageNumbers = document.getElementById('pageNumbers');
    pageNumbers.innerHTML = '';
    
    for (let i = 1; i <= totalPages; i++) {
        if (i === 1 || i === totalPages || (i >= currentPage - 2 && i <= currentPage + 2)) {
            const pageBtn = document.createElement('span');
            pageBtn.className = `page-number ${i === currentPage ? 'active' : ''}`;
            pageBtn.textContent = i;
            pageBtn.onclick = () => {
                currentPage = i;
                renderServicesTable();
                updatePagination();
            };
            pageNumbers.appendChild(pageBtn);
        } else if (i === currentPage - 3 || i === currentPage + 3) {
            const ellipsis = document.createElement('span');
            ellipsis.textContent = '...';
            ellipsis.style.padding = '8px';
            pageNumbers.appendChild(ellipsis);
        }
    }
    
    // Update prev/next buttons
    document.getElementById('prevPage').disabled = currentPage === 1;
    document.getElementById('nextPage').disabled = currentPage === totalPages;
}

// Change page
function changePage(direction) {
    const totalPages = Math.ceil(filteredServices.length / itemsPerPage);
    const newPage = currentPage + direction;
    
    if (newPage >= 1 && newPage <= totalPages) {
        currentPage = newPage;
        renderServicesTable();
        updatePagination();
    }
}

// Open service details
async function openServiceDetails(serviceId) {
    try {
        const response = await fetch(`${API_BASE}/service/${serviceId}`, {
            credentials: 'include'
        });
        if (!response.ok) throw new Error('Failed to fetch service details');
        
        const service = await response.json();
        displayServiceModal(service);
    } catch (error) {
        console.error('Error loading service details:', error);
        alert('Error loading service details. Please try again.');
    }
}

// Display service modal
function displayServiceModal(service) {
    const modal = document.getElementById('serviceModal');
    const content = document.getElementById('serviceModalContent');
    
    // Store service ID for admin actions
    selectedServiceId = service.id || service.id_bsic || service.id_mtc;
    
    // Format staff data
    let staffHtml = '<p>No staff information available</p>';
    if (service.staff && typeof service.staff === 'object') {
        staffHtml = Object.entries(service.staff)
            .map(([type, count]) => `<p><strong>${escapeHtml(type)}:</strong> ${count}</p>`)
            .join('');
    }
    
    content.innerHTML = `
        <h2>${escapeHtml(service.service_name || service.name || 'Service')}</h2>
        <div class="service-details">
            <div class="detail-section">
                <h3>Basic Information</h3>
                <p><strong>Name:</strong> ${escapeHtml(service.service_name || service.name || 'Not specified')}</p>
                <p><strong>Address:</strong> ${escapeHtml(service.address || 'Not specified')}</p>
                <p><strong>Phone:</strong> ${escapeHtml(service.phone || 'Not specified')}</p>
                <p><strong>City:</strong> ${escapeHtml(service.city || 'Not specified')}</p>
                <p><strong>Region:</strong> ${escapeHtml(service.region || 'Not specified')}</p>
                <p><strong>Country:</strong> ${escapeHtml(service.country || 'Not specified')}</p>
            </div>
            <div class="detail-section">
                <h3>Classification</h3>
                <p><strong>Age Group:</strong> ${escapeHtml(service.age_group || 'Not specified')}</p>
                <p><strong>Diagnostic Group:</strong> ${escapeHtml(service.diagnostic_group || 'Not specified')}</p>
                <p><strong>DESDE Code:</strong> ${escapeHtml(service.desde_code || 'Not specified')}</p>
            </div>
            <div class="detail-section">
                <h3>Resources</h3>
                <p><strong>Beds:</strong> ${service.beds || 0}</p>
                <p><strong>Places:</strong> ${service.places || 0}</p>
                <p><strong>Capacity:</strong> ${service.capacity || 0}</p>
            </div>
            <div class="detail-section">
                <h3>Staff</h3>
                <div class="staff-list">
                    ${staffHtml}
                </div>
            </div>
        </div>
    `;
    
    // Show admin actions if admin
    const adminActions = document.getElementById('adminModalActions');
    if (adminActions) {
        adminActions.style.display = currentRole === 'admin' ? 'block' : 'none';
    }
    
    modal.style.display = 'block';
}

// Close service modal
function closeServiceModal() {
    document.getElementById('serviceModal').style.display = 'none';
}

// Close modal when clicking outside
window.onclick = function(event) {
    const modal = document.getElementById('serviceModal');
    const editModal = document.getElementById('editServiceModal');
    if (event.target == modal) {
        closeServiceModal();
    }
    if (event.target == editModal) {
        closeEditServiceModal();
    }
}

// Admin functions
let selectedServiceId = null;
let selectedServiceName = null; // Store name for confirmation dialogs

function goToDataEntry(serviceId = null, mode = 'edit') {
    const params = new URLSearchParams();
    if (mode) params.set('mode', mode);
    if (serviceId != null && serviceId !== '') params.set('service_id', String(serviceId));
    const query = params.toString();
    window.location.href = query ? `data-entry.html?${query}` : 'data-entry.html';
}

function showAddServiceModal() {
    selectedServiceId = null;
    selectedServiceName = null;
    goToDataEntry(null, 'add');
}

function editCurrentService() {
    if (selectedServiceId) {
        closeServiceModal();
        goToDataEntry(selectedServiceId, 'edit');
    }
}

async function openEditServiceModal(serviceId) {
    if (!serviceId) {
        alert('Please select a service first.');
        return;
    }
    closeServiceModal();
    goToDataEntry(serviceId, 'edit');
}

function closeEditServiceModal() {
    document.getElementById('editServiceModal').style.display = 'none';
    // Don't clear selection here - let user keep selection for potential re-edit
}

async function saveService(event) {
    event.preventDefault();
    
    if (currentRole !== 'admin') {
        alert('You do not have permission to perform this action.');
        return;
    }
    
    // Get form values
    const serviceName = document.getElementById('formServiceName').value.trim();
    const serviceType = document.getElementById('formServiceType').value.trim();
    
    // Validate required fields
    if (!serviceName) {
        alert('Service Name is required.');
        document.getElementById('formServiceName').focus();
        return;
    }
    
    if (!serviceType) {
        alert('Service Type is required.');
        document.getElementById('formServiceType').focus();
        return;
    }
    
    const formData = {
        service_name: serviceName,
        address: document.getElementById('formAddress').value.trim() || null,
        phone: document.getElementById('formPhone').value.trim() || null,
        city: document.getElementById('formCity').value.trim() || null,
        region: document.getElementById('formRegion').value.trim() || null,
        country: document.getElementById('formCountry').value.trim() || null,
        sector: document.getElementById('formSector').value || null,
        service_type: serviceType,
        age_group: document.getElementById('formAgeGroup').value || null,
        desde_code: document.getElementById('formDesdeCode').value.trim() || null,
        beds: parseInt(document.getElementById('formBeds').value) || 0,
        places: parseInt(document.getElementById('formPlaces').value) || 0,
        capacity: parseInt(document.getElementById('formCapacity').value) || 0
    };
    
    try {
        const url = selectedServiceId 
            ? `${API_BASE}/service/${selectedServiceId}`
            : `${API_BASE}/services`;
        const method = selectedServiceId ? 'PUT' : 'POST';
        
        const response = await fetch(url, {
            method: method,
            headers: {
                'Content-Type': 'application/json'
            },
            credentials: 'include',
            body: JSON.stringify(formData)
        });
        
        const result = await response.json();
        
        if (!response.ok) {
            const errorMsg = result.error || 'Failed to save service';
            const missing = result.missing ? ` Missing: ${result.missing.join(', ')}` : '';
            throw new Error(errorMsg + missing);
        }
        
        // Clear selection after successful save
        const wasEdit = !!selectedServiceId;
        selectedServiceId = null;
        selectedServiceName = null;
        
        closeEditServiceModal();
        loadServices();
        loadStatistics();
        updateAdminActionButtons();
        alert(wasEdit ? 'Service updated successfully!' : 'Service added successfully!');
    } catch (error) {
        console.error('Error saving service:', error);
        alert(`Error saving service: ${error.message || 'Please check if the backend supports this operation.'}`);
    }
}

async function deleteCurrentService() {
    if (!selectedServiceId) return;
    deleteService(selectedServiceId);
}

async function deleteService(serviceId) {
    if (currentRole !== 'admin') {
        alert('You do not have permission to perform this action.');
        return;
    }
    
    try {
        const response = await fetch(`${API_BASE}/service/${serviceId}`, {
            method: 'DELETE',
            credentials: 'include'
        });
        
        const result = await response.json();
        
        if (!response.ok) {
            throw new Error(result.error || 'Failed to delete service');
        }
        
        // Clear selection
        selectedServiceId = null;
        selectedServiceName = null;
        
        closeServiceModal();
        loadServices();
        loadStatistics();
        updateAdminActionButtons();
        alert('Service deleted successfully!');
    } catch (error) {
        console.error('Error deleting service:', error);
        alert(`Error deleting service: ${error.message || 'Please check if the backend supports this operation.'}`);
    }
}

function editSelectedService() {
    if (!selectedServiceId) {
        alert('Please select a service first.');
        return;
    }
    
    if (currentRole !== 'admin') {
        alert('You do not have permission to perform this action.');
        return;
    }
    
    // Confirmation for edit
    if (confirm(`Edit service: "${selectedServiceName}"?`)) {
        goToDataEntry(selectedServiceId, 'edit');
    }
}

function deleteSelectedService() {
    if (!selectedServiceId) {
        alert('Please select a service first.');
        return;
    }
    
    if (currentRole !== 'admin') {
        alert('You do not have permission to perform this action.');
        return;
    }
    
    // Strong confirmation dialog
    const confirmed = confirm(
        `⚠️ WARNING: Delete Service\n\n` +
        `Service: "${selectedServiceName}"\n` +
        `ID: ${selectedServiceId}\n\n` +
        `This action CANNOT be undone. All data for this service will be permanently deleted.\n\n` +
        `Are you absolutely sure you want to delete this service?`
    );
    
    if (confirmed) {
        // Double confirmation
        const doubleConfirm = confirm(
            `Final confirmation:\n\n` +
            `Delete "${selectedServiceName}"?\n\n` +
            `Click OK to permanently delete this service.`
        );
        
        if (doubleConfirm) {
            deleteService(selectedServiceId);
        }
    }
}

// Load statistics
async function loadStatistics() {
    try {
        const response = await fetch(`${API_BASE}/status`);
        
        if (!response.ok) {
            const errorData = await response.json().catch(() => ({}));
            throw new Error(errorData.error || `HTTP ${response.status}: Failed to fetch statistics`);
        }
        
        const stats = await response.json();
        
        // Check if response contains error
        if (stats.error) {
            console.warn('Statistics endpoint returned error:', stats.error);
            // Use fallback values
            stats.total_services = 0;
            stats.available_beds = 0;
            stats.available_places = 0;
        }
        
        const totalServices = stats.total_services || allServices.length || 0;
        const availableBeds = stats.available_beds || allServices.reduce((sum, s) => sum + (s.beds || 0), 0);
        const availablePlaces = stats.available_places || allServices.reduce((sum, s) => sum + (s.places || 0), 0);
        
        // Update bottom stats panel
        document.getElementById('totalServices').textContent = totalServices;
        document.getElementById('availableBeds').textContent = availableBeds;
        document.getElementById('availablePlaces').textContent = availablePlaces;
        
        // Update sidebar stats
        const sidebarServices = document.getElementById('sidebarServices');
        const sidebarBeds = document.getElementById('sidebarBeds');
        const sidebarPlaces = document.getElementById('sidebarPlaces');
        if (sidebarServices) sidebarServices.textContent = totalServices;
        if (sidebarBeds) sidebarBeds.textContent = availableBeds;
        if (sidebarPlaces) sidebarPlaces.textContent = availablePlaces;
        
        // Update dashboard widgets
        const widgetTotalServices = document.getElementById('widgetTotalServices');
        if (widgetTotalServices) widgetTotalServices.textContent = totalServices;
        
        // Calculate capacity utilization
        const totalCapacity = availableBeds + availablePlaces;
        const utilization = totalCapacity > 0 ? Math.round((totalServices / totalCapacity) * 100) : 0;
        const capacityPercent = document.getElementById('capacityPercent');
        const capacityRing = document.getElementById('capacityRing');
        if (capacityPercent) capacityPercent.textContent = utilization + '%';
        if (capacityRing) {
            const circumference = 2 * Math.PI * 50;
            const offset = circumference - (utilization / 100) * circumference;
            capacityRing.style.strokeDashoffset = offset;
        }
        
        // Update regions count
        const uniqueRegions = new Set(allServices.map(s => s.region).filter(r => r && r !== 'N/A'));
        const widgetRegions = document.getElementById('widgetRegions');
        if (widgetRegions) widgetRegions.textContent = uniqueRegions.size;
        
        // Update staff count
        const totalStaff = allServices.reduce((sum, s) => sum + (s.staff_count || s.staff || 0), 0);
        const widgetStaff = document.getElementById('widgetStaff');
        if (widgetStaff) widgetStaff.textContent = totalStaff;
        
    } catch (error) {
        console.error('Error loading statistics:', error);
        // Fallback to calculated values
        const totalServices = allServices.length || 0;
        const availableBeds = allServices.reduce((sum, s) => sum + (s.beds || 0), 0);
        const availablePlaces = allServices.reduce((sum, s) => sum + (s.places || 0), 0);
        
        document.getElementById('totalServices').textContent = totalServices;
        document.getElementById('availableBeds').textContent = availableBeds;
        document.getElementById('availablePlaces').textContent = availablePlaces;
    }
}

// Analytics state
let analyticsSelectedServiceId = null;
let analyticsSelectedServiceData = null;
let analyticsMap = null;
let analyticsMarkers = [];
let markerClusterGroup = null;
let analyticsCharts = {};

// Initialize analytics page
function initAnalyticsPage() {
    populateAnalyticsServiceDropdown();
    loadAnalytics();
}

// Initialize map in analytics sidebar
function initAnalyticsMap() {
    const mapContainer = document.getElementById('analyticsMap');
    if (!mapContainer || analyticsMap) return;
    
    analyticsMap = L.map('analyticsMap', {
        zoomControl: true,
        scrollWheelZoom: true
    }).setView([43.3183, -2.0082], 10);
    
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '© OpenStreetMap contributors',
        maxZoom: 18
    }).addTo(analyticsMap);

    // Catchment polygons under markers
    addCatchmentPolygonsToMap(analyticsMap, 'analytics');
    
    loadServicesForAnalyticsMap();
}

// Load services and add markers to analytics map with clustering
async function loadServicesForAnalyticsMap() {
    if (!analyticsMap) return;
    
    try {
        const services = filteredServices.length > 0 ? filteredServices : allServices;
        
        // Clear existing markers and cluster group
        if (markerClusterGroup) {
            analyticsMap.removeLayer(markerClusterGroup);
        }
        analyticsMarkers = [];
        
        // Create new marker cluster group
        markerClusterGroup = L.markerClusterGroup({
            chunkedLoading: true,
            maxClusterRadius: 50,
            spiderfyOnMaxZoom: true,
            showCoverageOnHover: false,
            zoomToBoundsOnClick: true
        });
        
        let skippedCount = 0;
        services.forEach(service => {
            const coords = getServiceCoordinates(service);
            
            // Skip services without valid coordinates
            if (!coords) {
                skippedCount++;
                return;
            }
            
            const [lat, lng] = coords;
            
            // Determine marker color based on sector
            const color = getServiceColor(service);
            
            // Create custom icon
            const icon = L.divIcon({
                className: 'custom-marker',
                html: `<div style="background-color: ${color}; width: 12px; height: 12px; border-radius: 50%; border: 2px solid white; box-shadow: 0 2px 4px rgba(0,0,0,0.3);"></div>`,
                iconSize: [12, 12],
                iconAnchor: [6, 6]
            });
            
            const marker = L.marker([lat, lng], { icon: icon });
            
            // Store service data in marker
            marker.options.serviceId = service.id || service.id_bsic || service.id_mtc;
            marker.serviceData = service;
            
            // Create popup with service details
            const popupContent = `
                <div class="map-popup">
                    <h4 style="margin: 0 0 8px 0; font-size: 14px; font-weight: 600; color: #1f2937;">
                        ${escapeHtml(service.service_name || service.name || 'Unknown Service')}
                    </h4>
                    <div style="font-size: 12px; color: #6b7280; line-height: 1.6;">
                        <div><strong>Type:</strong> ${escapeHtml(service.service_type || 'N/A')}</div>
                        <div><strong>Sector:</strong> ${escapeHtml(service.sector || 'N/A')}</div>
                        <div><strong>Region:</strong> ${escapeHtml(service.region || 'N/A')}</div>
                        <div><strong>City:</strong> ${escapeHtml(service.city || 'N/A')}</div>
                        <div><strong>Age Group:</strong> ${escapeHtml(service.age_group || 'N/A')}</div>
                        <div><strong>DESDE Code:</strong> ${escapeHtml(service.desde_code || 'N/A')}</div>
                        <div><strong>Capacity:</strong> ${formatNumber(service.capacity || 0)}</div>
                    </div>
                    <button onclick="selectServiceFromMap(${service.id || service.id_bsic || service.id_mtc})" 
                            style="margin-top: 8px; padding: 6px 12px; background: #6366f1; color: white; border: none; border-radius: 4px; cursor: pointer; font-size: 12px; font-weight: 500;">
                        View Analytics
                    </button>
                </div>
            `;
            
            marker.bindPopup(popupContent, {
                maxWidth: 280,
                className: 'custom-popup'
            });
            
            // Hover tooltip
            marker.bindTooltip(service.service_name || service.name || 'Service', {
                permanent: false,
                direction: 'top',
                className: 'map-tooltip'
            });
            
            // Click handler - update analytics for this service
            marker.on('click', () => {
                selectServiceForAnalytics(service);
            });
            
            // Highlight selected service
            if (analyticsSelectedServiceId === (service.id || service.id_bsic)) {
                marker.setIcon(L.divIcon({
                    className: 'custom-marker selected',
                    html: `<div style="background-color: ${color}; width: 16px; height: 16px; border-radius: 50%; border: 3px solid white; box-shadow: 0 2px 8px rgba(0,0,0,0.4);"></div>`,
                    iconSize: [16, 16],
                    iconAnchor: [8, 8]
                }));
            }
            
            markerClusterGroup.addLayer(marker);
            analyticsMarkers.push(marker);
        });
        
        // Add cluster group to map
        if (skippedCount > 0) {
            console.log(`Skipped ${skippedCount} services without valid coordinates in analytics map`);
        }
        console.log(`Added ${markerClusterGroup.getLayers().length} markers to analytics map`);
        
        analyticsMap.addLayer(markerClusterGroup);
        
    } catch (error) {
        console.error('Error loading services for analytics map:', error);
    }
}

// Select service from map popup button
function selectServiceFromMap(serviceId) {
    const service = allServices.find(s => String(s.id || s.id_bsic || s.id_mtc) === String(serviceId));
    if (service) {
        selectServiceForAnalytics(service);
    }
}

// Get color for service marker
function getServiceColor(service) {
    const sector = service.sector || 'N/A';
    const colors = {
        'Health': '#10b981',
        'Social': '#3b82f6',
        'Education': '#f59e0b',
        'Justice': '#ef4444',
        'Others': '#8b5cf6'
    };
    return colors[sector] || '#6366f1';
}

// Select service and update analytics
async function selectServiceForAnalytics(service) {
    analyticsSelectedServiceId = service.id || service.id_bsic || service.id_mtc;
    analyticsSelectedServiceData = service;
    
    // Update selected service info panel
    const nameEl = document.getElementById('selectedServiceName');
    const typeEl = document.getElementById('selectedServiceType');
    const sectorEl = document.getElementById('selectedServiceSector');
    const regionEl = document.getElementById('selectedServiceRegion');
    const ageEl = document.getElementById('selectedServiceAgeGroup');
    const desdeEl = document.getElementById('selectedServiceDesde');
    const capacityEl = document.getElementById('selectedServiceCapacity');
    
    if (nameEl) nameEl.textContent = service.service_name || service.name || 'Unknown Service';
    if (typeEl) typeEl.textContent = service.service_type || 'N/A';
    if (sectorEl) sectorEl.textContent = service.sector || 'N/A';
    if (regionEl) regionEl.textContent = service.region || 'N/A';
    if (ageEl) ageEl.textContent = service.age_group || 'N/A';
    if (desdeEl) desdeEl.textContent = service.desde_code || 'N/A';
    if (capacityEl) capacityEl.textContent = formatNumber(service.capacity || 0);
    
    const infoPanel = document.getElementById('selectedServiceInfo');
    if (infoPanel) infoPanel.style.display = 'block';
    
    // Update subtitle
    const subtitleEl = document.getElementById('analyticsSubtitle');
    if (subtitleEl) subtitleEl.textContent = service.service_name || service.name || 'Selected Service';

    const serviceSelect = document.getElementById('analyticsServiceSelect');
    if (serviceSelect) serviceSelect.value = String(analyticsSelectedServiceId);
    
    // Update map markers
    analyticsMarkers.forEach(marker => {
        if (typeof marker.setStyle !== 'function') return;
        const markerServiceId = marker.options.serviceId;
        if (markerServiceId === analyticsSelectedServiceId) {
            marker.setStyle({ radius: 12, weight: 3, fillOpacity: 1 });
        } else {
            marker.setStyle({ radius: 8, weight: 2, fillOpacity: 0.8 });
        }
    });
    
    // Load service-specific analytics
    await loadServiceAnalytics(service);
}

// Load analytics for specific service
async function loadServiceAnalytics(service) {
    try {
        // Fetch detailed service data
        const response = await fetch(`${API_BASE}/service/${analyticsSelectedServiceId}`);
        if (!response.ok) throw new Error('Failed to fetch service details');
        
        const serviceDetails = await response.json();
        
        // Update KPIs for this service
        updateServiceKPIs(serviceDetails);
        
        // Update charts with service-specific data
        updateServiceCharts(serviceDetails);
        
    } catch (error) {
        console.error('Error loading service analytics:', error);
    }
}

// Format number with thousands separators
function formatNumber(num) {
    if (num == null || isNaN(num)) return '0';
    const numValue = typeof num === 'string' ? parseFloat(num) : num;
    if (isNaN(numValue)) return '0';
    return Math.round(numValue).toLocaleString('en-US');
}

// Update KPIs for selected service
function updateServiceKPIs(service) {
    const totalEl = document.getElementById('kpiTotalServices');
    const bedsEl = document.getElementById('kpiBeds');
    const capacityEl = document.getElementById('kpiCapacity');
    const staffEl = document.getElementById('kpiStaff');
    
    if (totalEl) totalEl.textContent = '1';
    if (bedsEl) bedsEl.textContent = formatNumber(service.beds || 0);
    if (capacityEl) capacityEl.textContent = formatNumber(service.capacity || 0);
    
    // Fix: Convert staff values to numbers before summing
    const totalStaff = Object.values(service.staff || {})
        .reduce((sum, val) => {
            const numVal = parseFloat(val) || 0;
            return sum + numVal;
        }, 0);
    if (staffEl) staffEl.textContent = formatNumber(totalStaff);
    
}

// Update charts for selected service
function updateServiceCharts(service) {
    // Region chart - show this service's region
    const regionData = {};
    if (service.region) {
        regionData[service.region] = 1;
    }
    renderRegionChart(regionData);
    
    // Sector chart - show this service's sector
    const sectorData = {};
    if (service.sector) {
        sectorData[service.sector] = 1;
    }
    renderSectorChart(sectorData);
    
    // Age group chart
    const ageData = {};
    if (service.age_group) {
        ageData[service.age_group] = 1;
    }
    renderAgeGroupChart(ageData);
    
    // Staff chart - show staff distribution for this service
    renderStaffChart(service.staff || {});

    renderTopFacilitiesTable([service]);
}

// Render capacity gauges
function renderCapacityGauges(service) {
    const container = document.getElementById('capacityGauges');
    if (!container) return;
    
    container.innerHTML = '';
    
    const metrics = [
        { label: 'Beds', value: service.beds || 0, max: 100, color: '#6366f1' },
        { label: 'Places', value: service.places || 0, max: 100, color: '#10b981' },
        { label: 'Capacity', value: service.capacity || 0, max: 200, color: '#f59e0b' },
        { label: 'Utilization', value: calculateUtilization(service), max: 100, color: '#8b5cf6' }
    ];
    
    metrics.forEach(metric => {
        const gaugeDiv = document.createElement('div');
        gaugeDiv.className = 'capacity-gauge';
        
        const percentage = Math.min((metric.value / metric.max) * 100, 100);
        const circumference = 2 * Math.PI * 45;
        const offset = circumference - (percentage / 100) * circumference;
        
        gaugeDiv.innerHTML = `
            <div class="gauge-container">
                <svg class="gauge-svg" width="120" height="120">
                    <circle cx="60" cy="60" r="45" fill="none" stroke="#e5e7eb" stroke-width="8"/>
                    <circle cx="60" cy="60" r="45" fill="none" stroke="${metric.color}" 
                            stroke-width="8" stroke-dasharray="${circumference}" 
                            stroke-dashoffset="${offset}" stroke-linecap="round"/>
                </svg>
                <div class="gauge-value">${Math.round(percentage)}%</div>
            </div>
            <div class="gauge-label">${metric.label}</div>
            <div class="gauge-amount">${metric.value}</div>
        `;
        
        container.appendChild(gaugeDiv);
    });
}

function calculateUtilization(service) {
    const total = (service.beds || 0) + (service.places || 0);
    const used = service.capacity || 0;
    return total > 0 ? (used / total) * 100 : 0;
}

// Clear service selection
function clearServiceSelection() {
    analyticsSelectedServiceId = null;
    analyticsSelectedServiceData = null;
    const infoPanel = document.getElementById('selectedServiceInfo');
    if (infoPanel) infoPanel.style.display = 'none';
    
    const subtitleEl = document.getElementById('analyticsSubtitle');
    if (subtitleEl) subtitleEl.textContent = 'All Services';

    const serviceSelect = document.getElementById('analyticsServiceSelect');
    if (serviceSelect) serviceSelect.value = '';
    
    // Reset map markers
    loadServicesForAnalyticsMap();
    
    // Reload full analytics
    loadAnalytics();
}

// Reset analytics view
function resetAnalyticsView() {
    clearServiceSelection();
    if (analyticsMap) {
        analyticsMap.setView([43.3183, -2.0082], 10);
    }
}

// Load analytics
async function loadAnalytics() {
    showAnalyticsLoading(true);
    try {
        const response = await fetch(`${API_BASE}/analytics`, {
            credentials: 'include'
        });
        if (!response.ok) throw new Error('Failed to fetch analytics');
        
        const analytics = await response.json();

        // If a service is selected, show service-specific analytics
        if (analyticsSelectedServiceId && analyticsSelectedServiceData) {
            await loadServiceAnalytics(analyticsSelectedServiceData);
            renderTopFacilitiesTable([analyticsSelectedServiceData]);
            return;
        }
        
        // Otherwise show full analytics
        const filteredData = getFilteredAnalyticsData(analytics);
        const subtitleEl = document.getElementById('analyticsSubtitle');
        if (subtitleEl) subtitleEl.textContent = 'All Services';
        
        // Update KPIs
        updateFullKPIs();
        
        // Render charts
        renderRegionChart(filteredData.services_per_region || {});
        renderSectorChart(filteredData.services_per_sector || {});
        renderAgeGroupChart(filteredData.age_group_distribution || {});
        renderStaffChart(filteredData.staff_distribution || {});
        renderTopFacilitiesTable();
        
    } catch (error) {
        console.error('Error loading analytics:', error);
    } finally {
        showAnalyticsLoading(false);
    }
}

function showAnalyticsLoading(isLoading) {
    const loadingEl = document.getElementById('analyticsLoading');
    if (!loadingEl) return;
    loadingEl.style.display = isLoading ? 'flex' : 'none';
}

function getAnalyticsSourceServices() {
    return filteredServices.length > 0 ? filteredServices : allServices;
}

function populateAnalyticsServiceDropdown() {
    const select = document.getElementById('analyticsServiceSelect');
    if (!select) return;

    const previousValue = select.value;
    const options = getAnalyticsSourceServices()
        .slice()
        .sort((a, b) => (a.service_name || a.name || '').localeCompare(b.service_name || b.name || ''))
        .map(service => {
            const id = service.id || service.id_bsic || service.id_mtc;
            const name = escapeHtml(service.service_name || service.name || `Service ${id}`);
            return `<option value="${id}">${name}</option>`;
        });

    select.innerHTML = `<option value="">All Services</option>${options.join('')}`;
    if (previousValue && select.querySelector(`option[value="${previousValue}"]`)) {
        select.value = previousValue;
    } else if (analyticsSelectedServiceId) {
        select.value = String(analyticsSelectedServiceId);
    }
}

function renderTopFacilitiesTable(facilities = []) {
    const tbody = document.getElementById('analyticsCapacityTableBody');
    if (!tbody) return;

    let rows = [];
    if (Array.isArray(facilities) && facilities.length > 0) {
        rows = facilities.map(item => ({
            id: item.id || item.id_bsic || item.id_mtc || null,
            name: item.name || item.service_name || item.service || 'Unknown',
            region: item.region || 'N/A',
            capacity: parseFloat(item.capacity) || 0,
            beds: parseFloat(item.beds) || 0
        }));
    } else {
        rows = getAnalyticsSourceServices()
            .map(service => ({
                id: service.id || service.id_bsic || service.id_mtc || null,
                name: service.service_name || service.name || 'Unknown',
                region: service.region || 'N/A',
                capacity: parseFloat(service.capacity) || 0,
                beds: parseFloat(service.beds) || 0
            }));
    }

    rows = rows
        .filter(item => item.capacity > 0 || item.beds > 0)
        .sort((a, b) => b.capacity - a.capacity)
        .slice(0, 12);

    if (!rows.length) {
        tbody.innerHTML = '<tr><td colspan="4" class="loading">No data available</td></tr>';
        return;
    }

    tbody.innerHTML = rows.map(row => `
        <tr class="${row.id && String(row.id) === String(analyticsSelectedServiceId) ? 'is-active' : ''}" ${row.id ? `onclick="selectServiceFromMap(${row.id})"` : ''}>
            <td>${escapeHtml(row.name)}</td>
            <td>${escapeHtml(row.region)}</td>
            <td>${formatNumber(row.capacity)}</td>
            <td>${formatNumber(row.beds)}</td>
        </tr>
    `).join('');
}

function renderAnalyticsSummaryTable() {
    renderTopFacilitiesTable();
}

// Render overall capacity gauges
function renderOverallCapacityGauges(analytics) {
    const totalBeds = allServices.reduce((sum, s) => sum + (s.beds || 0), 0);
    const totalPlaces = allServices.reduce((sum, s) => sum + (s.places || 0), 0);
    const totalCapacity = allServices.reduce((sum, s) => sum + (s.capacity || 0), 0);
    
    const service = {
        beds: totalBeds,
        places: totalPlaces,
        capacity: totalCapacity
    };
    
    renderCapacityGauges(service);
}

// Update full KPIs
function updateFullKPIs() {
    const sourceServices = getAnalyticsSourceServices();
    const totalServices = sourceServices.length;
    const totalBeds = sourceServices.reduce((sum, s) => sum + (parseInt(s.beds) || 0), 0);
    const totalCapacity = sourceServices.reduce((sum, s) => sum + (parseInt(s.capacity) || 0), 0);
    const totalStaff = sourceServices.reduce((sum, s) => {
        const staff = parseInt(s.staff_count) || parseInt(s.staff) || 0;
        return sum + staff;
    }, 0);
    
    const totalEl = document.getElementById('kpiTotalServices');
    const bedsEl = document.getElementById('kpiBeds');
    const capacityEl = document.getElementById('kpiCapacity');
    const staffEl = document.getElementById('kpiStaff');
    
    if (totalEl) totalEl.textContent = formatNumber(totalServices);
    if (bedsEl) bedsEl.textContent = formatNumber(totalBeds);
    if (capacityEl) capacityEl.textContent = formatNumber(totalCapacity);
    if (staffEl) staffEl.textContent = formatNumber(totalStaff);
}

// Export analytics function
function exportAnalytics() {
    // Implementation for exporting analytics data
    console.log('Export analytics functionality to be implemented');
}

// Toggle chart type (placeholder)
function toggleChartType(chartId, type) {
    console.log(`Toggle ${chartId} to ${type} chart type`);
    // Implementation for chart type switching
}

// Get filtered analytics data
function getFilteredAnalyticsData(analytics) {
    // If no filters are active, return original data
    const hasActiveFilters = Object.values(currentFilters).some(v => v && v !== '');
    if (!hasActiveFilters) {
        return analytics;
    }
    
    // Filter services for analytics
    const filtered = filteredServices;
    
    // Recalculate analytics based on filtered services
    const filteredAnalytics = {
        services_per_region: {},
        services_per_sector: {},
        age_group_distribution: {},
        staff_distribution: analytics.staff_distribution || {}, // Keep original staff distribution
        largest_facilities: []
    };
    
    filtered.forEach(service => {
        // Services per region
        if (service.region && service.region !== 'N/A') {
            filteredAnalytics.services_per_region[service.region] = 
                (filteredAnalytics.services_per_region[service.region] || 0) + 1;
        }
        
        // Services per sector
        if (service.sector && service.sector !== 'N/A') {
            filteredAnalytics.services_per_sector[service.sector] = 
                (filteredAnalytics.services_per_sector[service.sector] || 0) + 1;
        }
        
        // Age group distribution
        if (service.age_group && service.age_group !== 'N/A') {
            filteredAnalytics.age_group_distribution[service.age_group] = 
                (filteredAnalytics.age_group_distribution[service.age_group] || 0) + 1;
        }
    });
    
    // Largest facilities
    filteredAnalytics.largest_facilities = filtered
        .filter(s => s.capacity && s.capacity > 0)
        .sort((a, b) => (b.capacity || 0) - (a.capacity || 0))
        .slice(0, 10)
        .map(s => ({
            id: s.id || s.id_bsic || s.id_mtc || null,
            name: s.service_name || s.name || 'Unknown',
            region: s.region || 'N/A',
            beds: s.beds || 0,
            capacity: s.capacity || 0
        }));
    
    return filteredAnalytics;
}

// Render charts using SVG
// Generic bar chart renderer
function renderBarChart(svgId, data, color = '#6366f1', maxBars = 10) {
    const svg = document.getElementById(svgId);
    if (!svg) return;
    
    // Handle empty data
    if (!data || Object.keys(data).length === 0) {
        svg.innerHTML = `
            <text x="200" y="150" text-anchor="middle" fill="#9ca3af" font-size="14">No data available</text>
        `;
        svg.setAttribute('viewBox', '0 0 400 300');
        return;
    }
    
    // Convert data entries to numbers and sort
    const entries = Object.entries(data)
        .map(([label, value]) => [label, parseFloat(value) || 0])
        .filter(([label, value]) => value > 0)
        .sort((a, b) => b[1] - a[1])
        .slice(0, maxBars);
    
    if (entries.length === 0) {
        svg.innerHTML = `
            <text x="200" y="150" text-anchor="middle" fill="#9ca3af" font-size="14">No data available</text>
        `;
        svg.setAttribute('viewBox', '0 0 400 300');
        return;
    }
    
    const maxValue = Math.max(...entries.map(e => e[1]), 1);
    const barWidth = Math.min(300 / entries.length, 30);
    const maxHeight = 250;
    const chartWidth = entries.length * (barWidth + 5) + 100;
    
    svg.innerHTML = '';
    svg.setAttribute('viewBox', `0 0 ${chartWidth} 300`);
    
    // Create tooltip group
    const tooltipGroup = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    tooltipGroup.setAttribute('id', `${svgId}-tooltip`);
    tooltipGroup.setAttribute('opacity', '0');
    tooltipGroup.setAttribute('pointer-events', 'none');
    
    const tooltipRect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    tooltipRect.setAttribute('fill', 'rgba(0, 0, 0, 0.85)');
    tooltipRect.setAttribute('rx', '6');
    tooltipRect.setAttribute('ry', '6');
    tooltipGroup.appendChild(tooltipRect);
    
    const tooltipText = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    tooltipText.setAttribute('fill', 'white');
    tooltipText.setAttribute('font-size', '12');
    tooltipText.setAttribute('font-weight', '600');
    tooltipText.setAttribute('x', '8');
    tooltipText.setAttribute('y', '18');
    tooltipGroup.appendChild(tooltipText);
    
    const tooltipValue = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    tooltipValue.setAttribute('fill', 'rgba(255, 255, 255, 0.9)');
    tooltipValue.setAttribute('font-size', '11');
    tooltipValue.setAttribute('x', '8');
    tooltipValue.setAttribute('y', '32');
    tooltipGroup.appendChild(tooltipValue);
    
    svg.appendChild(tooltipGroup);
    
    entries.forEach(([label, value], index) => {
        const numValue = parseFloat(value) || 0;
        const height = (numValue / maxValue) * maxHeight;
        const x = index * (barWidth + 5) + 50;
        const y = maxHeight - height + 25;
        
        // Bar group for interactivity
        const barGroup = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        barGroup.setAttribute('class', 'chart-bar-group');
        
        // Bar
        const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        rect.setAttribute('x', x);
        rect.setAttribute('y', y);
        rect.setAttribute('width', barWidth);
        rect.setAttribute('height', height);
        rect.setAttribute('fill', color);
        rect.setAttribute('rx', '2');
        rect.setAttribute('ry', '2');
        rect.style.cursor = 'pointer';
        rect.style.transition = 'all 0.2s ease';
        
        // Hover effects
        rect.addEventListener('mouseenter', (e) => {
            // Highlight bar
            rect.setAttribute('fill', lightenColor(color, 15));
            rect.setAttribute('stroke', darkenColor(color, 10));
            rect.setAttribute('stroke-width', '2');
            
            // Show tooltip
            const displayValue = numValue % 1 === 0 ? formatNumber(numValue) : numValue.toFixed(1);
            tooltipText.textContent = label;
            tooltipValue.textContent = `${displayValue} services`;
            
            // Calculate tooltip dimensions
            const textWidth = Math.max(
                tooltipText.getComputedTextLength(),
                tooltipValue.getComputedTextLength()
            );
            const tooltipHeight = 40;
            tooltipRect.setAttribute('width', textWidth + 16);
            tooltipRect.setAttribute('height', tooltipHeight);
            
            // Position tooltip above bar
            const tooltipX = x + barWidth / 2 - (textWidth + 16) / 2;
            const tooltipY = y - tooltipHeight - 10;
            tooltipGroup.setAttribute('transform', `translate(${tooltipX}, ${tooltipY})`);
            tooltipGroup.setAttribute('opacity', '1');
        });
        
        rect.addEventListener('mouseleave', () => {
            rect.setAttribute('fill', color);
            rect.setAttribute('stroke-width', '0');
            tooltipGroup.setAttribute('opacity', '0');
        });
        
        barGroup.appendChild(rect);
        
        // Value label
        const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        text.setAttribute('x', x + barWidth / 2);
        text.setAttribute('y', y - 5);
        text.setAttribute('text-anchor', 'middle');
        text.setAttribute('font-size', '11');
        text.setAttribute('font-weight', '600');
        text.setAttribute('fill', '#1f2937');
        const displayValue = numValue % 1 === 0 ? formatNumber(numValue) : numValue.toFixed(1);
        text.textContent = displayValue;
        barGroup.appendChild(text);
        
        // Label
        const labelText = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        labelText.setAttribute('x', x + barWidth / 2);
        labelText.setAttribute('y', maxHeight + 40);
        labelText.setAttribute('text-anchor', 'middle');
        labelText.setAttribute('font-size', '10');
        labelText.setAttribute('fill', '#6b7280');
        const displayLabel = label.length > 12 ? label.substring(0, 12) + '...' : label;
        labelText.textContent = displayLabel;
        barGroup.appendChild(labelText);
        
        svg.appendChild(barGroup);
    });
}

// Helper functions for color manipulation
function lightenColor(color, percent) {
    const num = parseInt(color.replace("#", ""), 16);
    const amt = Math.round(2.55 * percent);
    const R = Math.min(255, (num >> 16) + amt);
    const G = Math.min(255, ((num >> 8) & 0x00FF) + amt);
    const B = Math.min(255, (num & 0x0000FF) + amt);
    return "#" + (0x1000000 + R * 0x10000 + G * 0x100 + B).toString(16).slice(1);
}

function darkenColor(color, percent) {
    const num = parseInt(color.replace("#", ""), 16);
    const amt = Math.round(2.55 * percent);
    const R = Math.max(0, (num >> 16) - amt);
    const G = Math.max(0, ((num >> 8) & 0x00FF) - amt);
    const B = Math.max(0, (num & 0x0000FF) - amt);
    return "#" + (0x1000000 + R * 0x10000 + G * 0x100 + B).toString(16).slice(1);
}

function toggleChartEmpty(emptyId, hasData) {
    const emptyEl = document.getElementById(emptyId);
    if (!emptyEl) return;
    emptyEl.style.display = hasData ? 'none' : 'flex';
}

function getTopEntries(data, maxItems = 10) {
    return Object.entries(data || {})
        .map(([label, value]) => [label, parseFloat(value) || 0])
        .filter(([, value]) => value > 0)
        .sort((a, b) => b[1] - a[1])
        .slice(0, maxItems);
}

function buildChartDataset(entries) {
    return {
        labels: entries.map(([label]) => label),
        values: entries.map(([, value]) => value)
    };
}

function upsertAnalyticsChart(chartKey, canvasId, chartConfig) {
    const canvas = document.getElementById(canvasId);
    if (!canvas || typeof Chart === 'undefined') return;

    if (analyticsCharts[chartKey]) {
        analyticsCharts[chartKey].destroy();
    }
    analyticsCharts[chartKey] = new Chart(canvas, chartConfig);
}

function renderRegionChart(data) {
    const entries = getTopEntries(data, 12);
    toggleChartEmpty('regionChartEmpty', entries.length > 0);
    if (!entries.length) {
        if (analyticsCharts.region) {
            analyticsCharts.region.destroy();
            analyticsCharts.region = null;
        }
        return;
    }

    const dataset = buildChartDataset(entries);
    upsertAnalyticsChart('region', 'regionChartCanvas', {
        type: 'bar',
        data: {
            labels: dataset.labels,
            datasets: [{
                label: 'Services',
                data: dataset.values,
                backgroundColor: '#2563eb',
                borderRadius: 8,
                borderSkipped: false
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            animation: { duration: 500, easing: 'easeOutCubic' },
            plugins: { legend: { display: false }, tooltip: { enabled: true } },
            scales: {
                y: { beginAtZero: true, ticks: { precision: 0 } },
                x: { ticks: { maxRotation: 0, autoSkip: true } }
            }
        }
    });
}

function renderSectorChart(data) {
    const entries = getTopEntries(data, 8);
    toggleChartEmpty('sectorChartEmpty', entries.length > 0);
    if (!entries.length) {
        if (analyticsCharts.sector) {
            analyticsCharts.sector.destroy();
            analyticsCharts.sector = null;
        }
        return;
    }

    const dataset = buildChartDataset(entries);
    upsertAnalyticsChart('sector', 'sectorChartCanvas', {
        type: 'doughnut',
        data: {
            labels: dataset.labels,
            datasets: [{
                data: dataset.values,
                backgroundColor: ['#2563eb', '#10b981', '#8b5cf6', '#14b8a6', '#6366f1', '#059669', '#7c3aed', '#0ea5e9'],
                borderWidth: 0
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            animation: { duration: 500, easing: 'easeOutCubic' },
            plugins: { legend: { position: 'bottom' }, tooltip: { enabled: true } }
        }
    });
}

function renderAgeGroupChart(data) {
    const entries = getTopEntries(data, 8);
    toggleChartEmpty('ageChartEmpty', entries.length > 0);
    if (!entries.length) {
        if (analyticsCharts.age) {
            analyticsCharts.age.destroy();
            analyticsCharts.age = null;
        }
        return;
    }

    const dataset = buildChartDataset(entries);
    upsertAnalyticsChart('age', 'ageChartCanvas', {
        type: 'bar',
        data: {
            labels: dataset.labels,
            datasets: [{
                label: 'Services',
                data: dataset.values,
                backgroundColor: '#8b5cf6',
                borderRadius: 8,
                borderSkipped: false
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            animation: { duration: 500, easing: 'easeOutCubic' },
            plugins: { legend: { display: false }, tooltip: { enabled: true } },
            scales: { y: { beginAtZero: true, ticks: { precision: 0 } } }
        }
    });
}

function renderStaffChart(data) {
    const entries = getTopEntries(data, 10);
    toggleChartEmpty('staffChartEmpty', entries.length > 0);
    if (!entries.length) {
        if (analyticsCharts.staff) {
            analyticsCharts.staff.destroy();
            analyticsCharts.staff = null;
        }
        return;
    }

    const dataset = buildChartDataset(entries);
    upsertAnalyticsChart('staff', 'staffChartCanvas', {
        type: 'bar',
        data: {
            labels: dataset.labels,
            datasets: [{
                label: 'Staff',
                data: dataset.values,
                backgroundColor: '#10b981',
                borderRadius: 8,
                borderSkipped: false
            }]
        },
        options: {
            indexAxis: 'y',
            responsive: true,
            maintainAspectRatio: false,
            animation: { duration: 500, easing: 'easeOutCubic' },
            plugins: { legend: { display: false }, tooltip: { enabled: true } },
            scales: { x: { beginAtZero: true, ticks: { precision: 0 } } }
        }
    });
}

function renderCapacityChart(data) {
    renderTopFacilitiesTable(data);
}

// Initialize dashboard map
let dashboardMap = null;
let dashboardMarkers = [];

function refreshDashboardMapSize() {
    if (!dashboardMap) return;
    setTimeout(() => dashboardMap.invalidateSize(), 0);
    setTimeout(() => dashboardMap.invalidateSize(), 180);
}

function initDashboardMap() {
    const mapContainer = document.getElementById('dashboardMap');
    if (!mapContainer || dashboardMap) return;
    
    // Initialize map centered on Gipuzkoa
    dashboardMap = L.map('dashboardMap').setView([43.3183, -2.0082], 10);
    
    // Add OpenStreetMap tiles
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '© OpenStreetMap contributors',
        maxZoom: 18
    }).addTo(dashboardMap);

    // Catchment polygons under markers
    addCatchmentPolygonsToMap(dashboardMap, 'dashboard');
    
    // Load and display service markers
    loadServicesForDashboardMap();
    refreshDashboardMapSize();
}

async function loadServicesForDashboardMap() {
    if (!dashboardMap) return;
    
    try {
        const services = filteredServices.length > 0 ? filteredServices : allServices;
        
        // Clear existing markers
        dashboardMarkers.forEach(marker => dashboardMap.removeLayer(marker));
        dashboardMarkers = [];
        
        // Add markers
        let skippedCount = 0;
        services.forEach(service => {
            const coords = getServiceCoordinates(service);
            
            // Skip services without valid coordinates
            if (!coords) {
                skippedCount++;
                return;
            }
            
            const [lat, lng] = coords;
            
            const marker = L.circleMarker([lat, lng], {
                radius: 10,
                fillColor: '#3498db',
                color: '#2980b9',
                weight: 2,
                opacity: 1,
                fillOpacity: 0.7
            }).addTo(dashboardMap);
            
            marker.bindTooltip(service.service_name || service.name || 'Service', {
                permanent: false,
                direction: 'top'
            });
            
            marker.on('click', () => {
                openServiceDetails(service.id || service.id_bsic || service.id_mtc);
            });
            
            dashboardMarkers.push(marker);
        });
        
        if (skippedCount > 0) {
            console.log(`Skipped ${skippedCount} services without valid coordinates in dashboard map`);
        }
        console.log(`Added ${dashboardMarkers.length} markers to dashboard map`);
    } catch (error) {
        console.error('Error loading services for dashboard map:', error);
    }
}

// Utility functions
function escapeHtml(text) {
    if (text == null) return '';
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

function debounce(func, wait) {
    let timeout;
    return function executedFunction(...args) {
        const later = () => {
            clearTimeout(timeout);
            func(...args);
        };
        clearTimeout(timeout);
        timeout = setTimeout(later, wait);
    };
}

