// Wizard state
let currentStep = 1;
const totalSteps = 10;
let teamCounter = 0;

const DRAFT_KEY = 'desde_wizard_draft_v1';

// DESDE suggestion state
let suggestedDesdeCode = null;
let finalDesdeCode = null;
function resolveApiBase() {
    if (window.location.protocol === 'file:') {
        return 'http://localhost:5001';
    }
    const host = window.location.hostname || 'localhost';
    return `http://${host}:5001`;
}

const API_BASE = resolveApiBase();

document.addEventListener('DOMContentLoaded', async () => {
    const canAccess = await ensureDataEntryAccess();
    if (!canAccess) return;
    initializeWizard();
    setupDesdeSuggestion();
});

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

async function completeVerificationIfRequired(auth) {
    const role = (auth?.user?.role || '').toLowerCase();
    if (!auth?.verification_required || (role !== 'manager' && role !== 'admin')) {
        return true;
    }

    const req = await fetch(`${API_BASE}/auth/request-verification`, {
        method: 'POST',
        credentials: 'include'
    });
    const reqPayload = await req.json().catch(() => ({}));
    if (req.status === 401) {
        showToast(
            `Session cookie was not persisted. Open this app via http(s) on your host (current: ${window.location.origin}), not file://, log in again, then retry.`,
            true
        );
        return false;
    }
    if (!req.ok) {
        if (req.status === 429) {
            const retryAfter = Number(reqPayload.retry_after_seconds || 0);
            const minutes = retryAfter > 0 ? Math.ceil(retryAfter / 60) : null;
            showToast(
                minutes
                    ? `Too many verification requests. Try again in about ${minutes} minute(s).`
                    : 'Too many verification requests. Try again later.',
                true
            );
            return false;
        }
        showToast(reqPayload.error || 'Unable to request verification token.', true);
        return false;
    }

    let message = 'Verification is required. Enter the code sent to your email.';
    if (reqPayload.dev_verification_token) {
        message += `\n\nDevelopment token: ${reqPayload.dev_verification_token}`;
    }
    const token = window.prompt(message);
    if (!token) {
        showToast('Verification is required to continue.', true);
        return false;
    }

    const verify = await fetch(`${API_BASE}/auth/verify-email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ token: token.trim() })
    });
    const verifyPayload = await verify.json().catch(() => ({}));
    if (!verify.ok) {
        showToast(verifyPayload.error || 'Verification failed.', true);
        return false;
    }
    return true;
}

async function ensureDataEntryAccess() {
    const auth = await fetchAuthState();
    if (!auth.authenticated) {
        alert(
            `Please log in as manager/admin to access data entry. If you opened this page using file://, switch to http(s) (current origin: ${window.location.origin}) so session cookies work.`
        );
        window.location.href = 'index.html';
        return false;
    }

    const role = (auth.user?.role || '').toLowerCase();
    if (role !== 'manager' && role !== 'admin') {
        alert('Only manager/admin users can submit service data.');
        window.location.href = 'index.html';
        return false;
    }

    const verified = await completeVerificationIfRequired(auth);
    if (!verified) {
        window.location.href = 'index.html';
        return false;
    }
    return true;
}

function initializeWizard() {
    const nextBtn = document.getElementById('nextStepBtn');
    const prevBtn = document.getElementById('prevStepBtn');
    const saveDraftBtn = document.getElementById('saveDraftBtn');
    const submitBtn = document.getElementById('submitServiceBtn');
    const wizardForm = document.getElementById('wizardForm');

    nextBtn.addEventListener('click', () => goToStep(currentStep + 1));
    prevBtn.addEventListener('click', () => goToStep(currentStep - 1));
    saveDraftBtn.addEventListener('click', saveDraft);

    wizardForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!validateStep(currentStep)) return;
        
        // Validate DESDE code is present
        const desdeInput = document.getElementById('finalDesdeCode') || document.getElementById('finalDesdeCodeReview');
        const desdeCode = desdeInput ? desdeInput.value.trim() : finalDesdeCode;
        
        if (!desdeCode || desdeCode === 'Unknown') {
            showToast('Please enter or accept a DESDE code before submitting.', true);
            // Navigate to step 6 or 10 where DESDE code is shown
            if (currentStep < 6) goToStep(6);
            else if (currentStep < 10) goToStep(10);
            return;
        }
        
        const data = collectAllData();
        // Add final DESDE code to the data
        data.desde_code = desdeCode;

        try {
            const servicePayload = buildServicesPayload(data);
            const serviceResult = await submitCoreService(servicePayload);
            const surveyResult = await submitSurveyResponse(data);
            console.log('Final DESDE survey payload:', JSON.stringify(data, null, 2));
            showSubmissionSuccess(data, {
                ...surveyResult,
                ...serviceResult
            });
        } catch (error) {
            console.error('Error submitting survey:', error);
            showToast(error.message || 'Failed to submit service to server.', true);
        }
    });

    // Dynamic teams
    const addTeamBtn = document.getElementById('addTeamBtn');
    if (addTeamBtn) {
        addTeamBtn.addEventListener('click', addTeam);
    }

    // Conditional logic
    setupConditionalFields();

    // Try loading any saved draft
    loadDraft();

    // Initial UI state
    updateProgress();
    updateNavButtons();
    
    // Show DESDE section for managers (you can check user role here)
    // For now, we'll show it by default - you can add role checking later
    const desdeSection = document.getElementById('desdeSuggestionSection');
    const desdeReviewSection = document.getElementById('desdeReviewSection');
    if (desdeSection) desdeSection.style.display = 'block';
    if (desdeReviewSection) desdeReviewSection.style.display = 'block';
}

function goToStep(step) {
    if (step < 1 || step > totalSteps) return;
    if (step > currentStep && !validateStep(currentStep)) return;
    
    // Trigger DESDE suggestion when reaching step 6 or 10
    if (step === 6 || step === 10) {
        setTimeout(suggestDesdeCode, 300);
        if (step === 10) {
            setTimeout(populateReviewSummary, 500);
        }
    }

    const steps = document.querySelectorAll('.wizard-step');
    steps.forEach(s => {
        const sStep = Number(s.getAttribute('data-step'));
        s.classList.toggle('active', sStep === step);
    });

    currentStep = step;
    updateProgress();
    updateNavButtons();

    if (currentStep === totalSteps) {
        populateReviewSummary();
    }
}

function validateStep(step) {
    const stepEl = document.querySelector(`.wizard-step[data-step="${step}"]`);
    if (!stepEl) return true;

    let valid = true;
    const fields = stepEl.querySelectorAll('input, select, textarea');

    for (const field of fields) {
        if (!field.checkValidity()) {
            if (valid) {
                field.reportValidity();
            }
            valid = false;
        }
    }

    // Custom validation for survey date text input (dd/mm/yyyy)
    if (valid && step === 1) {
        const surveyDateInput = document.getElementById('surveyDate');
        if (surveyDateInput && !toIsoDateOrEmpty(surveyDateInput.value)) {
            surveyDateInput.setCustomValidity('Please use format dd/mm/yyyy.');
            surveyDateInput.reportValidity();
            valid = false;
        }
        if (surveyDateInput) surveyDateInput.setCustomValidity('');
    }
    return valid;
}

function updateProgress() {
    const percent = (currentStep / totalSteps) * 100;
    const progressFill = document.getElementById('progressFill');
    const progressText = document.getElementById('progressText');
    const stepIndicators = document.querySelectorAll('.wizard-step-indicator');

    if (progressFill) {
        progressFill.style.width = `${percent}%`;
    }
    if (progressText) {
        progressText.textContent = `Step ${currentStep} of ${totalSteps}`;
    }

    stepIndicators.forEach(indicator => {
        const s = Number(indicator.getAttribute('data-step'));
        indicator.classList.toggle('active', s === currentStep);
    });
}

function updateNavButtons() {
    const prevBtn = document.getElementById('prevStepBtn');
    const nextBtn = document.getElementById('nextStepBtn');
    const submitBtn = document.getElementById('submitServiceBtn');

    if (!prevBtn || !nextBtn || !submitBtn) return;

    prevBtn.disabled = currentStep === 1;
    nextBtn.style.display = currentStep === totalSteps ? 'none' : 'inline-flex';
    submitBtn.style.display = currentStep === totalSteps ? 'inline-flex' : 'none';

}

// Dynamic Teams (Step 4)
function addTeam() {
    teamCounter++;
    const teamId = `team-${teamCounter}`;

    const teamsContainer = document.getElementById('teamsContainer');
    const noTeamsMessage = document.getElementById('noTeamsMessage');
    const teamTemplate = document.getElementById('teamTemplate');
    const teamClone = teamTemplate.content.cloneNode(true);

    const teamCard = teamClone.querySelector('.team-card');
    teamCard.setAttribute('data-team-id', teamId);

    const teamNumber = teamClone.querySelector('.team-number');
    teamNumber.textContent = teamCounter;

    teamsContainer.appendChild(teamClone);

    if (noTeamsMessage) {
        noTeamsMessage.style.display = 'none';
    }

    const appendedTeamCard = teamsContainer.querySelector(`[data-team-id="${teamId}"]`);
    setupTeamListeners(appendedTeamCard);
}

function setupTeamListeners(teamElement) {
    if (!teamElement) return;

    const header = teamElement.querySelector('.team-header-main');
    const collapseToggle = teamElement.querySelector('.team-collapse-toggle');
    const removeBtn = teamElement.querySelector('.btn-remove-team');

    const toggle = () => {
        teamElement.classList.toggle('collapsed');
    };

    if (header) {
        header.addEventListener('click', (e) => {
            if (e.target.closest('.btn-remove-team')) return;
            toggle();
        });
    }
    if (collapseToggle) {
        collapseToggle.addEventListener('click', (e) => {
            e.stopPropagation();
            toggle();
        });
    }

    if (removeBtn) {
        removeBtn.addEventListener('click', () => {
            teamElement.remove();
            const remaining = document.querySelectorAll('.team-card').length;
            const noTeamsMessage = document.getElementById('noTeamsMessage');
            if (remaining === 0 && noTeamsMessage) {
                noTeamsMessage.style.display = 'block';
            }
        });
    }

    // Multiple location logic
    const multiLocationRadios = teamElement.querySelectorAll('input[name="teamMultiLocation"]');
    const satellitesGroup = teamElement.querySelector('.team-satellites-group');

    multiLocationRadios.forEach(radio => {
        radio.addEventListener('change', () => {
            if (radio.value === 'yes' && radio.checked) {
                satellitesGroup.style.display = 'block';
            } else if (radio.value === 'no' && radio.checked) {
                satellitesGroup.style.display = 'none';
                satellitesGroup.querySelector('.satellite-locations-container').innerHTML = '';
            }
        });
    });

    const addSatelliteBtn = teamElement.querySelector('.add-satellite-btn');
    const satelliteContainer = teamElement.querySelector('.satellite-locations-container');

    if (addSatelliteBtn && satelliteContainer) {
        addSatelliteBtn.addEventListener('click', () => addSatelliteLocation(satelliteContainer));
    }
}

function addSatelliteLocation(container) {
    const satelliteTemplate = document.getElementById('satelliteTemplate');
    const satelliteClone = satelliteTemplate.content.cloneNode(true);

    const removeBtn = satelliteClone.querySelector('.btn-remove-satellite');
    if (removeBtn) {
        removeBtn.addEventListener('click', function () {
            this.closest('.satellite-location-item').remove();
        });
    }

    container.appendChild(satelliteClone);
}

// Conditional sections (radios showing/hiding fields)
function setupConditionalFields() {
    // Step 5: specific condition
    const conditionRadios = document.querySelectorAll('input[name="targetsSpecificCondition"]');
    const specificConditionGroup = document.getElementById('specificConditionGroup');
    conditionRadios.forEach(r => {
        r.addEventListener('change', () => {
            if (r.value === 'yes' && r.checked) {
                specificConditionGroup.style.display = 'block';
            } else if (r.value === 'no' && r.checked) {
                specificConditionGroup.style.display = 'none';
                document.getElementById('specificCondition').value = '';
            }
        });
    });

    // Step 9: waiting list → average wait time
    const waitingRadios = document.querySelectorAll('input[name="waitingList"]');
    const avgWaitGroup = document.getElementById('averageWaitTimeGroup');
    waitingRadios.forEach(r => {
        r.addEventListener('change', () => {
            if (r.value === 'yes' && r.checked) {
                avgWaitGroup.style.display = 'block';
            } else if (r.value === 'no' && r.checked) {
                avgWaitGroup.style.display = 'none';
                document.getElementById('averageWaitTime').value = '';
            }
        });
    });
}

// Draft saving (localStorage, frontend-only)
function saveDraft() {
    const data = collectAllData();
    try {
        localStorage.setItem(DRAFT_KEY, JSON.stringify(data));
        showToast('Draft saved locally in this browser.');
    } catch (e) {
        console.warn('Unable to save draft to localStorage', e);
        showToast('Unable to save draft in this browser.', true);
    }
}

function loadDraft() {
    try {
        const raw = localStorage.getItem(DRAFT_KEY);
        if (!raw) return;
        const data = JSON.parse(raw);
        applyDataToForm(data);
    } catch (e) {
        console.warn('Unable to load draft from localStorage', e);
    }
}

function applyDataToForm(data) {
    if (!data || typeof data !== 'object') return;

    // Simple mapping: iterate over known ids/names
    const simpleFields = {
        // Step 1
        surveyDate: formatDateDdMmYyyy(data.surveyInfo?.surveyDate, '/'),
        respondentName: data.surveyInfo?.respondentName,
        respondentRole: data.surveyInfo?.respondentRole,
        respondentEmail: data.surveyInfo?.respondentEmail,
        respondentPhone: data.surveyInfo?.respondentPhone,
        // Step 2
        organisationName: data.organisation?.name,
        organisationType: data.organisation?.type,
        orgBuildingName: data.organisation?.address?.buildingName,
        orgStreet: data.organisation?.address?.street,
        orgTown: data.organisation?.address?.town,
        orgState: data.organisation?.address?.state,
        orgPostcode: data.organisation?.address?.postcode,
        orgCountry: data.organisation?.address?.country,
        // Step 3
        serviceName: data.service?.name,
        serviceDescription: data.service?.description,
        primaryServiceType: data.service?.primaryType,
        yearServiceStarted: data.service?.yearStarted,
        // Step 6
        maxLengthOfStay: data.characteristics?.maxLengthOfStay,
        levelOfSupport: data.characteristics?.levelOfSupport,
        staffToUserRatio: data.characteristics?.staffToUserRatio,
        // Step 7
        numberOfBeds: data.resources?.beds,
        numberOfPlaces: data.resources?.places,
        // Step 9
        primaryFundingSource: data.accessFunding?.primaryFundingSource,
        averageWaitTime: data.accessFunding?.averageWaitTime,
        // Step 10
        systemGaps: data.qualitative?.systemGaps,
        barriersToCare: data.qualitative?.barriersToCare,
        recentSystemChanges: data.qualitative?.recentSystemChanges,
        additionalComments: data.qualitative?.additionalComments
    };

    Object.entries(simpleFields).forEach(([id, value]) => {
        const el = document.getElementById(id);
        if (el != null && value != null) {
            el.value = value;
        }
    });

    // Radios & checkboxes
    if (data.service?.multiLocation != null) {
        const val = data.service.multiLocation ? 'yes' : 'no';
        const radio = document.querySelector(`input[name="serviceMultiLocation"][value="${val}"]`);
        if (radio) radio.checked = true;
    }

    if (data.population?.targetsSpecificCondition != null) {
        const val = data.population.targetsSpecificCondition ? 'yes' : 'no';
        const radio = document.querySelector(`input[name="targetsSpecificCondition"][value="${val}"]`);
        if (radio) radio.checked = true;
    }

    if (data.population?.separateByAge != null) {
        const val = data.population.separateByAge ? 'yes' : 'no';
        const radio = document.querySelector(`input[name="separateByAge"][value="${val}"]`);
        if (radio) radio.checked = true;
    }

    if (data.characteristics?.overnightAccommodation != null) {
        const val = data.characteristics.overnightAccommodation ? 'yes' : 'no';
        const radio = document.querySelector(`input[name="overnightAccommodation"][value="${val}"]`);
        if (radio) radio.checked = true;
    }

    if (data.characteristics?.hospitalBased != null) {
        const val = data.characteristics.hospitalBased ? 'yes' : 'no';
        const radio = document.querySelector(`input[name="hospitalBased"][value="${val}"]`);
        if (radio) radio.checked = true;
    }

    if (data.characteristics?.crisisService != null) {
        const val = data.characteristics.crisisService ? 'yes' : 'no';
        const radio = document.querySelector(`input[name="crisisService"][value="${val}"]`);
        if (radio) radio.checked = true;
    }

    if (data.characteristics?.outreachSupport != null) {
        const val = data.characteristics.outreachSupport ? 'yes' : 'no';
        const radio = document.querySelector(`input[name="outreachSupport"][value="${val}"]`);
        if (radio) radio.checked = true;
    }

    if (data.resources?.secureEnvironment != null) {
        const val = data.resources.secureEnvironment ? 'yes' : 'no';
        const radio = document.querySelector(`input[name="secureEnvironment"][value="${val}"]`);
        if (radio) radio.checked = true;
    }

    if (data.accessFunding?.referralRequired != null) {
        const val = data.accessFunding.referralRequired ? 'yes' : 'no';
        const radio = document.querySelector(`input[name="referralRequired"][value="${val}"]`);
        if (radio) radio.checked = true;
    }

    if (data.accessFunding?.waitingList != null) {
        const val = data.accessFunding.waitingList ? 'yes' : 'no';
        const radio = document.querySelector(`input[name="waitingList"][value="${val}"]`);
        if (radio) radio.checked = true;
    }

    if (data.accessFunding?.telehealthAvailable != null) {
        const val = data.accessFunding.telehealthAvailable ? 'yes' : 'no';
        const radio = document.querySelector(`input[name="telehealthAvailable"][value="${val}"]`);
        if (radio) radio.checked = true;
    }

    // Checkboxes / multi-selects (age groups, etc.) are left out for brevity but can be re-applied similarly.
}

// Collect all data into a structured object
function collectAllData() {
    // Helper for checkbox groups
    const getCheckedValues = (selector) =>
        Array.from(document.querySelectorAll(selector))
            .filter(el => el.checked)
            .map(el => el.value);

    const languages = getCheckedValues('input[name="languagesSpoken"]:checked');

    // Teams
    const teams = Array.from(document.querySelectorAll('.team-card')).map(card => {
        const satellites = Array.from(card.querySelectorAll('.satellite-location-item')).map(item => ({
            buildingName: item.querySelector('input[name="satelliteBuildingName"]')?.value || '',
            street: item.querySelector('input[name="satelliteStreet"]')?.value || '',
            town: item.querySelector('input[name="satelliteTown"]')?.value || '',
            state: item.querySelector('input[name="satelliteState"]')?.value || '',
            postcode: item.querySelector('input[name="satellitePostcode"]')?.value || ''
        }));

        const multiLocVal = card.querySelector('input[name="teamMultiLocation"]:checked')?.value;

        return {
            id: card.getAttribute('data-team-id'),
            name: card.querySelector('input[name="teamName"]')?.value || '',
            function: card.querySelector('select[name="teamFunction"]')?.value || '',
            primaryActivity: card.querySelector('select[name="primaryServiceActivity"]')?.value || '',
            operatesMultipleLocations: multiLocVal === 'yes',
            satelliteLocations: satellites
        };
    });

    const surveyDateInput = document.getElementById('surveyDate');
    const surveyDateIso = toIsoDateOrEmpty(surveyDateInput?.value || '');

    return {
        surveyInfo: {
            surveyDate: surveyDateIso,
            respondentName: document.getElementById('respondentName')?.value || '',
            respondentRole: document.getElementById('respondentRole')?.value || '',
            respondentEmail: document.getElementById('respondentEmail')?.value || '',
            respondentPhone: document.getElementById('respondentPhone')?.value || ''
        },
        organisation: {
            name: document.getElementById('organisationName')?.value || '',
            type: document.getElementById('organisationType')?.value || '',
            address: {
                buildingName: document.getElementById('orgBuildingName')?.value || '',
                street: document.getElementById('orgStreet')?.value || '',
                town: document.getElementById('orgTown')?.value || '',
                state: document.getElementById('orgState')?.value || '',
                postcode: document.getElementById('orgPostcode')?.value || '',
                country: document.getElementById('orgCountry')?.value || ''
            }
        },
        service: {
            name: document.getElementById('serviceName')?.value || '',
            description: document.getElementById('serviceDescription')?.value || '',
            primaryType: document.getElementById('primaryServiceType')?.value || '',
            yearStarted: document.getElementById('yearServiceStarted')?.value || '',
            multiLocation: document.querySelector('input[name="serviceMultiLocation"]:checked')?.value === 'yes'
        },
        teams,
        population: {
            targetsSpecificCondition: document.querySelector('input[name="targetsSpecificCondition"]:checked')?.value === 'yes',
            specificCondition: document.getElementById('specificCondition')?.value || '',
            specialPopulationGroups: getCheckedValues('input[name="specialPopulationGroups"]:checked'),
            ageGroupsServed: getCheckedValues('input[name="ageGroupsServed"]:checked'),
            separateByAge: document.querySelector('input[name="separateByAge"]:checked')?.value === 'yes'
        },
        characteristics: {
            // DESDE structural dimensions (from Diego SQL script)
            careType: document.getElementById('careType')?.value || '',
            severity: document.getElementById('severity')?.value || '',
            mobility: document.getElementById('mobility')?.value || '',
            intensity: document.getElementById('intensity')?.value || '',
            serviceTime: document.getElementById('serviceTime')?.value || '',
            careDimension: document.getElementById('careDimension')?.value || '',
            daysPerWeek: document.getElementById('daysPerWeek')?.value || '',
            continuity: document.getElementById('continuity')?.value || '',
            place: document.getElementById('place')?.value || '',
            workStructure: document.getElementById('workStructure')?.value || '',
            employment: document.getElementById('employment')?.value || '',
            timeUse: document.getElementById('timeUse')?.value || '',
            otherDay: document.getElementById('otherDay')?.value || '',
            physicianCover: document.getElementById('physicianCover')?.value || '',
            supportLevel: document.getElementById('supportLevel')?.value || '',
            temporality: document.getElementById('temporality')?.value || '',
            timeStays: document.getElementById('timeStays')?.value || '',

            // Existing service characteristics driving DESDE code suggestion
            overnightAccommodation: document.querySelector('input[name="overnightAccommodation"]:checked')?.value === 'yes',
            hospitalBased: document.querySelector('input[name="hospitalBased"]:checked')?.value === 'yes',
            maxLengthOfStay: document.getElementById('maxLengthOfStay')?.value || '',
            levelOfSupport: document.getElementById('levelOfSupport')?.value || '',
            staffToUserRatio: document.getElementById('staffToUserRatio')?.value || '',
            crisisService: document.querySelector('input[name="crisisService"]:checked')?.value === 'yes',
            outreachSupport: document.querySelector('input[name="outreachSupport"]:checked')?.value === 'yes'
        },
        resources: {
            beds: document.getElementById('numberOfBeds')?.value || '',
            places: document.getElementById('numberOfPlaces')?.value || '',
            secureEnvironment: document.querySelector('input[name="secureEnvironment"]:checked')?.value === 'yes'
        },
        workforce: {
            psychiatrists: {
                fte: document.querySelector('input[name="psychiatristsFte"]')?.value || '',
                headcount: document.querySelector('input[name="psychiatristsHeadcount"]')?.value || ''
            },
            psychologists: {
                fte: document.querySelector('input[name="psychologistsFte"]')?.value || '',
                headcount: document.querySelector('input[name="psychologistsHeadcount"]')?.value || ''
            },
            registeredNurses: {
                fte: document.querySelector('input[name="registeredNursesFte"]')?.value || '',
                headcount: document.querySelector('input[name="registeredNursesHeadcount"]')?.value || ''
            },
            socialWorkers: {
                fte: document.querySelector('input[name="socialWorkersFte"]')?.value || '',
                headcount: document.querySelector('input[name="socialWorkersHeadcount"]')?.value || ''
            },
            occupationalTherapists: {
                fte: document.querySelector('input[name="occupationalTherapistsFte"]')?.value || '',
                headcount: document.querySelector('input[name="occupationalTherapistsHeadcount"]')?.value || ''
            },
            caseManagers: {
                fte: document.querySelector('input[name="caseManagersFte"]')?.value || '',
                headcount: document.querySelector('input[name="caseManagersHeadcount"]')?.value || ''
            },
            counsellors: {
                fte: document.querySelector('input[name="counsellorsFte"]')?.value || '',
                headcount: document.querySelector('input[name="counsellorsHeadcount"]')?.value || ''
            },
            peerWorkers: {
                fte: document.querySelector('input[name="peerWorkersFte"]')?.value || '',
                headcount: document.querySelector('input[name="peerWorkersHeadcount"]')?.value || ''
            },
            supportWorkers: {
                fte: document.querySelector('input[name="supportWorkersFte"]')?.value || '',
                headcount: document.querySelector('input[name="supportWorkersHeadcount"]')?.value || ''
            },
            youthWorkers: {
                fte: document.querySelector('input[name="youthWorkersFte"]')?.value || '',
                headcount: document.querySelector('input[name="youthWorkersHeadcount"]')?.value || ''
            },
            volunteers: {
                fte: document.querySelector('input[name="volunteersFte"]')?.value || '',
                headcount: document.querySelector('input[name="volunteersHeadcount"]')?.value || ''
            }
        },
        accessFunding: {
            primaryFundingSource: document.getElementById('primaryFundingSource')?.value || '',
            referralRequired: document.querySelector('input[name="referralRequired"]:checked')?.value === 'yes',
            referralSources: getCheckedValues('input[name="referralSources"]:checked'),
            waitingList: document.querySelector('input[name="waitingList"]:checked')?.value === 'yes',
            averageWaitTime: document.getElementById('averageWaitTime')?.value || '',
            accessibilityFeatures: getCheckedValues('input[name="accessibilityFeatures"]:checked'),
            telehealthAvailable: document.querySelector('input[name="telehealthAvailable"]:checked')?.value === 'yes',
            languagesSpoken: languages
        },
        qualitative: {
            systemGaps: document.getElementById('systemGaps')?.value || '',
            barriersToCare: document.getElementById('barriersToCare')?.value || '',
            recentSystemChanges: document.getElementById('recentSystemChanges')?.value || '',
            additionalComments: document.getElementById('additionalComments')?.value || ''
        },
        metadata: {
            savedAt: new Date().toISOString()
        }
    };
}

function populateReviewSummary() {
    const summaryEl = document.getElementById('reviewSummary');
    if (!summaryEl) return;
    const data = collectAllData();
    
    // Get final DESDE code
    const desdeInput = document.getElementById('finalDesdeCode') || document.getElementById('finalDesdeCodeReview');
    const desdeCode = desdeInput ? desdeInput.value.trim() : finalDesdeCode || suggestedDesdeCode || 'Not set';
    
    const lightweight = {
        surveyInfo: {
            ...data.surveyInfo,
            surveyDateDisplay: formatDateDdMmYyyy(data.surveyInfo?.surveyDate, '/')
        },
        organisation: data.organisation,
        service: data.service,
        teamsCount: data.teams.length,
        population: data.population,
        characteristics: data.characteristics,
        resources: data.resources,
        desde_code: desdeCode,
        workforceSummary: {
            psychiatristsFte: data.workforce.psychiatrists.fte,
            staffRolesCounted: Object.keys(data.workforce).length
        },
        accessFunding: {
            primaryFundingSource: data.accessFunding.primaryFundingSource,
            waitingList: data.accessFunding.waitingList,
            averageWaitTime: data.accessFunding.averageWaitTime,
            telehealthAvailable: data.accessFunding.telehealthAvailable
        }
    };
    summaryEl.textContent = JSON.stringify(lightweight, null, 2);
    
    // Update DESDE code in review section
    const reviewCode = document.getElementById('desdeReviewCode');
    if (reviewCode) {
        reviewCode.textContent = desdeCode;
    }
}

function mapOrganisationTypeToSector(organisationType) {
    const value = (organisationType || '').toLowerCase().trim();
    const byOrganisationType = {
        'public-health-service': 'Health',
        'other-public-agency': 'Social',
        'ngo': 'Social',
        'private-provider': 'Others',
        'other': 'Others'
    };
    return byOrganisationType[value] || 'Others';
}

function mapAgeGroupsToCode(ageGroupsServed) {
    const selected = new Set((ageGroupsServed || []).map((v) => String(v).toLowerCase()));
    if (selected.has('all-ages')) return 'GX';
    if (selected.size === 0) return 'AX';

    const hasChildren = selected.has('children') || selected.has('adolescents');
    const hasAdults = selected.has('young-adults') || selected.has('adults');
    const hasOlderAdults = selected.has('older-adults');
    const buckets = [hasChildren, hasAdults, hasOlderAdults].filter(Boolean).length;

    if (buckets > 1) return 'GX';
    if (hasChildren) return 'CX';
    if (hasOlderAdults) return 'OX';
    return 'AX';
}

function mapDiagnosticGroup(population) {
    const condition = String(population?.specificCondition || '').toLowerCase();
    const targetsSpecificCondition = Boolean(population?.targetsSpecificCondition);
    const specialGroups = new Set((population?.specialPopulationGroups || []).map((v) => String(v).toLowerCase()));

    if (targetsSpecificCondition) {
        const byCondition = {
            'schizophrenia-psychosis': 'F20',
            'anxiety-depression': 'F0-F9',
            'eating-disorders': 'F0-F9',
            'perinatal': 'F0-F9',
            'suicide-prevention': 'F0-F9',
            'alcohol-drug': 'F10-19'
        };
        if (byCondition[condition]) return byCondition[condition];
    }

    if (specialGroups.has('none')) return 'F0-F9';
    if (specialGroups.has('justice') || specialGroups.has('homeless')) return 'ZX';
    return 'F0-F9';
}

function toIntegerOrZero(value) {
    const num = parseInt(value, 10);
    return Number.isFinite(num) && num > 0 ? num : 0;
}

function buildServicesPayload(data) {
    const organisation = data.organisation || {};
    const address = organisation.address || {};
    const service = data.service || {};
    const population = data.population || {};
    const resources = data.resources || {};

    const beds = toIntegerOrZero(resources.beds);
    const places = toIntegerOrZero(resources.places);

    const addressParts = [
        address.buildingName || '',
        address.street || '',
        address.postcode || ''
    ].map((part) => String(part).trim()).filter(Boolean);

    return {
        service_name: service.name || '',
        service_type: service.primaryType || '',
        city: address.town || '',
        region: address.state || '',
        country: address.country || '',
        address: addressParts.join(', '),
        phone: (data.surveyInfo || {}).respondentPhone || '',
        sector: mapOrganisationTypeToSector(organisation.type),
        age_group: mapAgeGroupsToCode(population.ageGroupsServed),
        desde_code: data.desde_code || '',
        beds,
        places,
        capacity: beds + places
    };
}

async function submitCoreService(payload) {
    const response = await fetch(`${API_BASE}/services`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        },
        credentials: 'include',
        body: JSON.stringify(payload)
    });

    let result = null;
    try {
        result = await response.json();
    } catch (error) {
        result = null;
    }

    if (!response.ok) {
        const serverMessage = result && result.error ? result.error : `HTTP ${response.status}`;
        if (response.status === 401) {
            throw new Error('Session expired or not logged in. Please log in as manager/admin and try again.');
        }
        throw new Error(`Service creation failed: ${serverMessage}`);
    }

    return result || {};
}

async function submitSurveyResponse(data) {
    const response = await fetch(`${API_BASE}/survey-responses`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        },
        credentials: 'include',
        body: JSON.stringify(data)
    });

    let payload = null;
    try {
        payload = await response.json();
    } catch (error) {
        payload = null;
    }

    if (!response.ok) {
        const serverMessage = payload && payload.error ? payload.error : `HTTP ${response.status}`;
        if (response.status === 401) {
            throw new Error('Session expired or not logged in. Please log in as manager/admin and try again.');
        }
        throw new Error(`Server rejected submission: ${serverMessage}`);
    }

    return payload || {};
}

function showSubmissionSuccess(data, result = {}) {
    const formContainer = document.querySelector('.form-container');
    const existing = document.querySelector('.submission-banner');
    if (existing) existing.remove();

    const banner = document.createElement('div');
    banner.className = 'section-card success-message submission-banner';
    banner.style.marginTop = '1.5rem';
    const responseId = result.id_survey_response ? `Survey ID: <strong>${result.id_survey_response}</strong> · ` : '';
    const bsicId = result.id_bsic ? `BSIC ID: <strong>${result.id_bsic}</strong> · ` : '';
    const mtcId = result.id_mtc ? `MTC ID: <strong>${result.id_mtc}</strong> · ` : '';
    banner.innerHTML = `
        <h2 style="margin-bottom: 0.75rem;">✓ Service created and survey saved</h2>
        <p style="margin-bottom: 0.5rem;">A new service was added to core tables and your full form was recorded in <strong>glocal_db2.survey_response</strong>.</p>
        <p style="margin-bottom: 0.5rem; font-size: 0.9rem;">${bsicId}${mtcId}${responseId}DESDE: <strong>${data.desde_code || 'N/A'}</strong></p>
        <p style="margin-bottom: 0.5rem; font-size: 0.9rem;">Service: <strong>${data.service.name || 'N/A'}</strong> · Organisation: <strong>${data.organisation.name || 'N/A'}</strong> · Teams: <strong>${data.teams.length}</strong></p>
        <p style="font-size: 0.8rem; opacity: 0.9;">Submission complete.</p>
        <button type="button" id="downloadSubmissionPdfBtn" class="btn btn-primary" style="margin-top: 0.75rem;">
            Download PDF
        </button>
    `;
    formContainer.appendChild(banner);
    const pdfBtn = document.getElementById('downloadSubmissionPdfBtn');
    if (pdfBtn) {
        pdfBtn.addEventListener('click', () => downloadSubmissionPdf(data, result));
    }
    banner.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function sanitizeFilenamePart(value) {
    return String(value || 'submission')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '')
        .slice(0, 50) || 'submission';
}

function formatDateDdMmYyyy(value = new Date(), separator = '/') {
    let date = value;
    if (typeof value === 'string') {
        const isoMatch = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (isoMatch) {
            const [, yyyy, mm, dd] = isoMatch;
            return `${dd}${separator}${mm}${separator}${yyyy}`;
        }
        const dmyMatch = value.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
        if (dmyMatch) {
            const [, dd, mm, yyyy] = dmyMatch;
            return `${dd}${separator}${mm}${separator}${yyyy}`;
        }
        const parsed = new Date(value);
        if (!Number.isNaN(parsed.getTime())) {
            date = parsed;
        } else {
            return String(value || '');
        }
    }
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
        return '';
    }
    const d = String(date.getDate()).padStart(2, '0');
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const y = String(date.getFullYear());
    return `${d}${separator}${m}${separator}${y}`;
}

function toIsoDateOrEmpty(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';

    const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (isoMatch) return raw;

    const dmyMatch = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (!dmyMatch) return '';

    const [, ddStr, mmStr, yyyyStr] = dmyMatch;
    const dd = Number(ddStr);
    const mm = Number(mmStr);
    const yyyy = Number(yyyyStr);
    if (mm < 1 || mm > 12 || dd < 1 || dd > 31 || yyyy < 1900 || yyyy > 2100) return '';

    const candidate = new Date(Date.UTC(yyyy, mm - 1, dd));
    if (
        candidate.getUTCFullYear() !== yyyy ||
        candidate.getUTCMonth() + 1 !== mm ||
        candidate.getUTCDate() !== dd
    ) {
        return '';
    }
    return `${yyyyStr}-${mmStr}-${ddStr}`;
}

function downloadSubmissionPdf(data, result = {}) {
    const jsPdfRoot = window.jspdf;
    if (!jsPdfRoot || !jsPdfRoot.jsPDF) {
        showToast('PDF library did not load. Please refresh and try again.', true);
        return;
    }

    const { jsPDF } = jsPdfRoot;
    const doc = new jsPDF();

    const serviceName = data?.service?.name || 'N/A';
    const organisationName = data?.organisation?.name || 'N/A';
    const address = data?.organisation?.address || {};
    const locationLine = [address.street, address.town, address.state, address.country]
        .map((v) => String(v || '').trim())
        .filter(Boolean)
        .join(', ') || 'N/A';

    const submittedDate = formatDateDdMmYyyy(new Date(), '/');
    const lines = [
        'Mental Health Service Submission',
        '',
        `Submitted date: ${submittedDate}`,
        `Survey date: ${formatDateDdMmYyyy(data?.surveyInfo?.surveyDate, '/') || 'N/A'}`,
        result.id_survey_response ? `Survey ID: ${result.id_survey_response}` : '',
        result.id_bsic ? `BSIC ID: ${result.id_bsic}` : '',
        result.id_mtc ? `MTC ID: ${result.id_mtc}` : '',
        '',
        `Service: ${serviceName}`,
        `Organisation: ${organisationName}`,
        `DESDE code: ${data?.desde_code || 'N/A'}`,
        `Primary service type: ${data?.service?.primaryType || 'N/A'}`,
        `Location: ${locationLine}`,
        `Phone: ${data?.surveyInfo?.respondentPhone || 'N/A'}`,
        '',
        `Teams count: ${Array.isArray(data?.teams) ? data.teams.length : 0}`,
        `Beds: ${data?.resources?.beds || '0'}`,
        `Places: ${data?.resources?.places || '0'}`,
        `Primary funding source: ${data?.accessFunding?.primaryFundingSource || 'N/A'}`,
        `Languages spoken: ${(data?.accessFunding?.languagesSpoken || []).join(', ') || 'N/A'}`
    ].filter(Boolean);

    doc.setFontSize(12);
    let y = 20;
    lines.forEach((line, idx) => {
        if (idx === 0) doc.setFontSize(16);
        else doc.setFontSize(11);
        const wrapped = doc.splitTextToSize(line, 170);
        doc.text(wrapped, 20, y);
        y += (wrapped.length * 6) + 1;
        if (y > 280) {
            doc.addPage();
            y = 20;
        }
    });

    const dateTag = formatDateDdMmYyyy(new Date(), '-');
    const filename = `${sanitizeFilenamePart(serviceName)}-${dateTag}.pdf`;
    doc.save(filename);
}

function showToast(message, isError = false) {
    const existing = document.querySelector('.toast-banner');
    if (existing) existing.remove();

    const toast = document.createElement('div');
    toast.className = `toast-banner ${isError ? 'error-message' : 'success-message'}`;
    toast.textContent = message;
    toast.style.position = 'fixed';
    toast.style.bottom = '1.5rem';
    toast.style.right = '1.5rem';
    toast.style.maxWidth = '320px';
    toast.style.zIndex = '9999';

    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), 3500);
}

// DESDE Code Suggestion Functions
function setupDesdeSuggestion() {
    // Monitor key fields for changes
    const keyFields = [
        'primaryServiceType',
        'overnightAccommodation',
        'crisisService',
        'levelOfSupport',
        'maxLengthOfStay',
        'hospitalBased',
        'outreachSupport',
        'targetsSpecificCondition',
        'specificCondition',
        'ageGroupsServed'
    ];
    
    keyFields.forEach(fieldName => {
        const elements = document.querySelectorAll(`[name="${fieldName}"], #${fieldName}`);
        elements.forEach(el => {
            if (el) {
                el.addEventListener('change', debounce(suggestDesdeCode, 500));
            }
        });
    });
    
    // Initial suggestion if fields are already filled
    setTimeout(suggestDesdeCode, 1000);
}

async function suggestDesdeCode() {
    try {
        // Collect relevant form data
        const data = collectAllData();
        const characteristics = data.characteristics || {};
        const service = data.service || {};
        const population = data.population || {};
        
        // Prepare request payload
        const payload = {
            service_type: service.primaryType || '',
            overnight_accommodation: characteristics.overnightAccommodation || false,
            crisis_service: characteristics.crisisService || false,
            level_of_support: characteristics.levelOfSupport || '',
            max_length_of_stay: characteristics.maxLengthOfStay || '',
            hospital_based: characteristics.hospitalBased || false,
            outreach_support: characteristics.outreachSupport || false,
            age_group: mapAgeGroupsToCode(population.ageGroupsServed),
            diagnostic_group: mapDiagnosticGroup(population)
        };
        
        // Call the suggestion API
        const response = await fetch(`${API_BASE}/suggest_desde`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            credentials: 'include',
            body: JSON.stringify(payload)
        });
        
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }
        
        const result = await response.json();
        
        // Update UI with suggestion
        suggestedDesdeCode = result.desde_code;
        updateDesdeSuggestionUI(result);
        
    } catch (error) {
        console.error('Error getting DESDE suggestion:', error);
        showToast('Unable to get DESDE code suggestion. Please enter manually.', true);
        updateDesdeSuggestionUI({
            desde_code: 'Unknown',
            confidence: 'low',
            reason: 'Error occurred. Please enter DESDE code manually.'
        });
    }
}

function updateDesdeSuggestionUI(result) {
    const codeValue = document.getElementById('desdeCodeValue');
    const codeReview = document.getElementById('desdeReviewCode');
    const reason = document.getElementById('desdeSuggestionReason');
    const reviewReason = document.getElementById('desdeReviewReason');
    const confidence = document.getElementById('desdeConfidence');
    const acceptBtn = document.getElementById('acceptDesdeBtn');
    
    if (codeValue) {
        codeValue.textContent = result.desde_code || '-';
        codeValue.className = `desde-code-value confidence-${result.confidence || 'low'}`;
    }
    
    if (codeReview) {
        codeReview.textContent = finalDesdeCode || result.desde_code || '-';
    }
    
    if (reason) {
        reason.textContent = result.reason || 'No suggestion available';
    }
    
    if (reviewReason) {
        reviewReason.textContent = result.reason || 'Review and confirm the DESDE code';
    }
    
    if (confidence) {
        const confText = result.confidence ? `(${result.confidence} confidence)` : '';
        confidence.textContent = confText;
        confidence.className = `desde-confidence confidence-${result.confidence || 'low'}`;
    }
    
    if (acceptBtn) {
        acceptBtn.style.display = result.desde_code && result.desde_code !== 'Unknown' ? 'inline-flex' : 'none';
    }
}

function acceptSuggestedDesde() {
    if (!suggestedDesdeCode || suggestedDesdeCode === 'Unknown') {
        showToast('No valid suggestion to accept', true);
        return;
    }
    
    finalDesdeCode = suggestedDesdeCode;
    updateFinalDesdeCode(finalDesdeCode);
    showToast('DESDE code accepted: ' + finalDesdeCode);
}

function editDesdeCode() {
    const editSection = document.getElementById('desdeEditSection');
    const reviewEditSection = document.getElementById('desdeReviewEditSection');
    const finalInput = document.getElementById('finalDesdeCode');
    const reviewInput = document.getElementById('finalDesdeCodeReview');
    
    if (editSection) {
        editSection.style.display = 'block';
        if (finalInput) {
            finalInput.value = finalDesdeCode || suggestedDesdeCode || '';
            finalInput.focus();
        }
    }
    
    if (reviewEditSection) {
        reviewEditSection.style.display = 'block';
        if (reviewInput) {
            reviewInput.value = finalDesdeCode || suggestedDesdeCode || '';
            reviewInput.focus();
        }
    }
}

function updateFinalDesdeCode(code) {
    finalDesdeCode = code;
    
    // Update both input fields if they exist
    const finalInput = document.getElementById('finalDesdeCode');
    const reviewInput = document.getElementById('finalDesdeCodeReview');
    
    if (finalInput) finalInput.value = code || '';
    if (reviewInput) reviewInput.value = code || '';
    
    // Update review display
    const reviewCode = document.getElementById('desdeReviewCode');
    if (reviewCode) reviewCode.textContent = code || '-';
}

// Debounce helper function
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
