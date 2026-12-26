<script>
  import { guestInvitationName, guestInvitationVersion } from "$lib/services/expectedGuestLogic.js";
  import { untrack } from "svelte";
  import * as templates from "$lib/services/serviceTemplatesService.js";
  import * as followUpCrm from "$lib/services/followUpCrmService.js";
  import { Modal, Button, Input, Select, SearchableSelect } from "$lib/components/ui";
  import {
    buildAttendanceData,
    suggestedSundayDate,
    isGuest,
    isOutreachContact,
    resolveServiceCounts,
    summarizeNamedAttendance,
    validateServiceCounts,
    validateServiceSetup,
  } from "$lib/utils/serviceRecording.js";

  let { isOpen = $bindable(false), service = null, serviceRecords = [], onsave, ...restProps } = $props();

  let template = $state(null);
  let templateLoading = $state(false);
  let templateError = $state('');
  let setupRequest = 0;
  const usualIds = $derived(new Set(template?.expected_person_ids || []));
  let confirmedIds = $state(new Set());
  let guestInvitations = $state([]);
  let pendingInvitation = $state(null);
  let existingGuestId = $state('');
  let guestNotice = $state('');
  const availableInvitations = $derived(guestInvitations.filter(row => !row.entered_in_error && !row.person_archived && ['coming', 'tentative'].includes(row.state)));
  const invitedIds = $derived(new Set(availableInvitations.map(row => row.person_id).filter(Boolean)));
  let confirmedLoadError = $state('');
  let activeStep = $state(1);
  let formData = $state(emptyForm());
  let saving = $state(false);
  let requestId = $state(crypto.randomUUID());
  let errors = $state({});

  let people = $state([]);
  let selectedPersonIds = $state(new Set());
  let attendanceMetadata = $state({});
  let confirmedExistingIds = $state(new Set());
  let priorAttendance = $state({});
  let loadingPeople = $state(false);
  let attendanceDataLoaded = $state(false);
  let attendanceRequest = 0;
  let attendeeFilter = $state("members");
  let searchQuery = $state("");

  let showQuickAdd = $state(false);
  let quickAddData = $state({ first_name: "", last_name: "", phone: "" });
  let quickAddSaving = $state(false);
  let quickAddError = $state(null);

  let photos = $state([]);
  let uploading = $state(false);
  let uploadProgress = $state(0);
  let uploadError = $state(null);
  let initialFormSnapshot = $state("");

  const editingId = $derived(service?.id || service?._id);
  const mode = $derived(editingId ? "edit" : "create");
  let editVersion = $state(null);
  let initialAttendance = "";
  let editLoadError = $state("");
  const editPending = $derived(Boolean(editingId && !editVersion));
  const modalTitle = $derived(mode === "edit" ? "Update service record" : "Record service");
  const namedSummary = $derived(summarizeNamedAttendance(selectedPersonIds, attendanceMetadata, people));
  const resolvedCounts = $derived(resolveServiceCounts(formData, namedSummary));
  const unlistedAttendance = $derived(Math.max(0, resolvedCounts.total_attendance - namedSummary.named));

  const serviceTypeOptions = [
    { value: "sunday_service", label: "Sunday Service" },
    { value: "midweek_service", label: "Midweek Service" },
    { value: "special_service", label: "Special Service" },
    { value: "easter_service", label: "Easter Service" },
    { value: "christmas_service", label: "Christmas Service" },
  ];

  const steps = [
    { number: 1, label: "Setup", description: "When and where" },
    { number: 2, label: "Attendance", description: "Who was there" },
    { number: 3, label: "Review & save", description: "Totals and outcomes" },
  ];

  const filteredPeople = $derived(() => {
    let result = people.filter(person => person.member_status !== "archived" || selectedPersonIds.has(personId(person)));
    if (searchQuery.trim()) {
      // A name search spans the whole directory, including people outside the current tab.
    } else if (attendeeFilter === "invited") {
      result = result.filter(person => invitedIds.has(personId(person)));
    } else if (attendeeFilter === "confirmed") {
      result = result.filter(person => confirmedIds.has(String(personId(person))));
    } else if (attendeeFilter === "usual") {
      result = result.filter(person => person.member_status !== "archived" && usualIds.has(personId(person)));
    } else if (attendeeFilter === "members") {
      result = result.filter((person) => ["member", "leader"].includes(person.member_status));
    } else if (attendeeFilter === "guests") {
      result = result.filter(isGuest);
    } else if (attendeeFilter === "contacts") {
      result = result.filter(isOutreachContact);
    }
    if (searchQuery.trim()) {
      const query = searchQuery.trim().toLowerCase();
      result = result.filter((person) => personName(person).toLowerCase().includes(query));
    }
    return result;
  });

  $effect(() => {
    if (!isOpen) { setupRequest++; attendanceRequest++; return; }
    const nextFormData = emptyForm();
    editVersion = null;
    initialAttendance = "";
    editLoadError = "";
    requestId = crypto.randomUUID();
    activeStep = 1;
    errors = {};
    attendeeFilter = "members";
    searchQuery = "";
    showQuickAdd = false;
    quickAddData = { first_name: "", last_name: "", phone: "" };
    quickAddError = null;
    guestInvitations = []; pendingInvitation = null; existingGuestId = ''; guestNotice = '';
    uploadError = null;
    formData = nextFormData;
    photos = [];
    initialFormSnapshot = JSON.stringify(nextFormData);
    attendanceRequest++;
    attendanceDataLoaded = false;
    loadingPeople = false;
    selectedPersonIds = new Set();
    attendanceMetadata = {};
    confirmedExistingIds = new Set();
    confirmedIds = new Set();
    confirmedLoadError = '';
    template = null; templateError = ''; templateLoading = false;
    const key = ++setupRequest;
    if (editingId) void loadEdit(editingId, key);
    else void loadTemplate(key);
  });

  // The list may already be stale. Use only its ID, then initialise the whole
  // draft and its baseline from one read. Never refresh just the version.
  async function loadEdit(id, key) {
    editLoadError = "";
    const failure = "The saved service and attendance could not be loaded. Retry before editing.";
    let result;
    try {
      const servicesService = await import("$lib/services/servicesService");
      result = await servicesService.getForEdit(id);
    } catch {
      if (key === setupRequest) editLoadError = failure;
      return;
    }
    if (key !== setupRequest) return;
    const { data, error } = result ?? {};
    const saved = data?.service;
    const records = data?.attendanceData;
    if (error || saved?._id !== id || !Array.isArray(records) || records.some(row => !row?.person_id)
      || !Array.isArray(data.photos) || typeof data.version !== "string" || !data.version.trim()) {
      editLoadError = error?.data === "FORBIDDEN" ? "You don’t have permission to edit this service." : failure;
      return;
    }
    const nextFormData = {
      ...emptyForm(),
      service_date: saved.service_date || "",
      service_type: saved.service_type || "sunday_service",
      service_time: saved.service_time || "",
      location: saved.location || "",
      sermon_topic: saved.sermon_topic || "",
      sermon_speaker: saved.sermon_speaker || "",
      total_attendance: valueString(saved.total_attendance),
      guests_count: valueString(saved.guests_count),
      salvation_decisions: valueString(saved.salvation_decisions),
      tithers_count: valueString(saved.tithers_count),
      notes: saved.notes || "",
    };

    formData = nextFormData;
    initialFormSnapshot = JSON.stringify(nextFormData);
    photos = data.photos;
    selectedPersonIds = new Set(records.map(record => record.person_id));
    attendanceMetadata = Object.fromEntries(records.map(record => [record.person_id, record]));
    confirmedExistingIds = new Set(records.filter(record => record.explicit_first_visit).map(record => record.person_id));
    initialAttendance = JSON.stringify(buildAttendanceData(selectedPersonIds, attendanceMetadata));
    editVersion = data.version;
  }

  async function loadTemplate(key) {
    templateLoading = true;
    const result = await templates.get();
    if (key !== setupRequest) return;
    templateLoading = false;
    if (result.error) { templateError = 'Sunday defaults could not be loaded. Retry or continue with a blank setup.'; return; }
    template = result.data;
    if (template) {
      formData.service_time = template.service_time;
      formData.location = template.location;
      initialFormSnapshot = JSON.stringify(formData);
    }
  }

  function emptyForm() {
    return {
      service_date: untrack(() => suggestedSundayDate(serviceRecords)),
      service_type: "sunday_service",
      service_time: "09:00",
      location: "",
      sermon_topic: "",
      sermon_speaker: "",
      total_attendance: "",
      guests_count: "",
      salvation_decisions: "",
      tithers_count: "",
      notes: "",
    };
  }

  function valueString(value) {
    return value === null || value === undefined ? "" : String(value);
  }

  function personId(person) {
    return person?.id || person?._id;
  }

  function personName(person) {
    return [person?.first_name, person?.last_name].filter(Boolean).join(" ") || "Unknown person";
  }

  function journeyLabel(person) {
    if (isOutreachContact(person)) return "Outreach Contact";
    if (isGuest(person)) return "Non-member profile";
    if (!person?.member_status) return "Unknown status";
    return String(person.member_status).replace(/[_-]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
  }

  async function loadData() {
    const key = ++attendanceRequest;
    const serviceDate = formData.service_date;
    const serviceType = formData.service_type;
    loadingPeople = true;
    attendanceDataLoaded = false;
    try {
      const peopleService = await import("$lib/services/peopleService");
      const [peopleResult, forecastResult] = await Promise.all([
        peopleService.getAll(),
        serviceType === 'sunday_service' ? followUpCrm.getDashboard({ serviceDate }) : Promise.resolve(null),
      ]);
      if (key !== attendanceRequest) return;
      if (peopleResult.error) throw peopleResult.error;
      people = peopleResult.data || [];
      const ids = people.map(personId).filter(Boolean);

      if (serviceType === "sunday_service") {
        guestInvitations = forecastResult.data?.guest_invitations || [];
        if (forecastResult.error) confirmedLoadError = 'Sunday guest invitations could not be loaded. You can still use the People directory.';
      }
      const attendanceService = await import("$lib/services/attendanceService");
      const historyResult = await attendanceService.getAttendanceHistory(ids, serviceDate);
      if (key !== attendanceRequest) return;
      if (historyResult.error) throw historyResult.error;
      priorAttendance = historyResult.data || {};

      if (!editingId) {
        selectedPersonIds = new Set();
        attendanceMetadata = {};
        if (serviceType === "sunday_service") {
          const forecastIds = forecastResult.data?.attendance_forecast?.expected_person_ids;
          if (forecastResult.error || !Array.isArray(forecastIds)) {
            confirmedLoadError = 'Sunday confirmations could not be loaded. No one has been preselected.';
            attendeeFilter = 'all';
          } else {
            const availableIds = new Set(ids.map(String));
            confirmedIds = new Set(forecastIds.map(String).filter(id => availableIds.has(id)));
            selectedPersonIds = new Set(confirmedIds);
            attendanceMetadata = Object.fromEntries([...confirmedIds].map(id => {
              const person = people.find(candidate => String(personId(candidate)) === id);
              const isFirstGuestVisit = !priorAttendance[id] && (isGuest(person) || isOutreachContact(person));
              return [id, { first_timer: isFirstGuestVisit, explicit_first_visit: false }];
            }));
            attendeeFilter = confirmedIds.size ? "confirmed" : availableInvitations.length ? "invited" : "all";
          }
        } else attendeeFilter = "members";
      }
      attendanceDataLoaded = true;
    } catch (loadError) {
      if (key !== attendanceRequest) return;
      console.error("Failed to load attendance directory", loadError);
      errors = { ...errors, attendance: "Attendance could not be loaded. Retry before saving so existing check-ins are preserved." };
    } finally {
      if (key === attendanceRequest) loadingPeople = false;
    }
  }

  function togglePerson(id) {
    const next = new Set(selectedPersonIds);
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
      const person = people.find((candidate) => personId(candidate) === id);
      const isFirstGuestVisit = !priorAttendance[id] && (isGuest(person) || isOutreachContact(person));
      attendanceMetadata = {
        ...attendanceMetadata,
        [id]: {
          ...(attendanceMetadata[id] || {}),
          first_timer: isFirstGuestVisit,
          explicit_first_visit: confirmedExistingIds.has(id) || Boolean(attendanceMetadata[id]?.explicit_first_visit),
        },
      };
    }
    selectedPersonIds = next;
  }

  function toggleMetadata(id, field) {
    if (!selectedPersonIds.has(id)) return;
    if (field === "explicit_first_visit" && confirmedExistingIds.has(id)) return;
    const current = attendanceMetadata[id] || {};
    attendanceMetadata = {
      ...attendanceMetadata,
      [id]: { ...current, [field]: !current[field] },
    };
  }

  function invalidateAttendancePrefill() {
    attendanceRequest++;
    loadingPeople = false;
    attendanceDataLoaded = false;
    if (!editingId) {
      selectedPersonIds = new Set();
      attendanceMetadata = {};
    }
    confirmedIds = new Set();
    confirmedLoadError = '';
    guestInvitations = []; pendingInvitation = null; showQuickAdd = false;
  }

  async function goToStep(step) {
    if (editPending || templateLoading || loadingPeople || quickAddSaving) return;
    if (step > 1) {
      const setupErrors = validateServiceSetup(formData);
      if (Object.keys(setupErrors).length) {
        errors = setupErrors;
        activeStep = 1;
        return;
      }
    }
    errors = {};
    if (step > 1 && !attendanceDataLoaded) {
      activeStep = 2;
      await loadData();
      if (!attendanceDataLoaded) return;
    }
    activeStep = step;
  }

  function applyNamedTotals() {
    formData.total_attendance = String(namedSummary.named);
    formData.guests_count = String(namedSummary.guests);
    formData.salvation_decisions = String(namedSummary.salvationDecisions);
    formData.tithers_count = String(namedSummary.tithers);
  }

  function startGuest(invitation = null) {
    pendingInvitation = invitation;
    existingGuestId = '';
    quickAddData = { first_name: invitation?.first_name || '', last_name: invitation?.last_name || '', phone: invitation?.phone || '' };
    showQuickAdd = true; quickAddError = null; guestNotice = '';
  }

  function checkInGuest(person, explicitFirstVisit = false) {
    const id = personId(person);
    if (!people.some(candidate => personId(candidate) === id)) people = [...people, { ...person, id }];
    if (!selectedPersonIds.has(id)) togglePerson(id);
    if (explicitFirstVisit) attendanceMetadata = { ...attendanceMetadata, [id]: { ...attendanceMetadata[id], first_timer: true, explicit_first_visit: true } };
    searchQuery = ''; attendeeFilter = 'all'; showQuickAdd = false; pendingInvitation = null;
    guestNotice = `${personName(person)} is on this service’s checklist. Save the service to record attendance.`;
  }

  async function handleQuickAdd() {
    if (quickAddSaving || !attendanceDataLoaded) return;
    if (!existingGuestId && !quickAddData.first_name.trim()) {
      quickAddError = "First name is required"; return;
    }
    quickAddSaving = true; quickAddError = null;
    try {
      const peopleService = await import("$lib/services/peopleService");
      const existing = people.find(person => personId(person) === existingGuestId);
      let person = existing;
      if (pendingInvitation) {
        const result = await followUpCrm.saveExpectedGuest('link', {
          invitationId: pendingInvitation._id || pendingInvitation.id,
          expectedVersion: pendingInvitation.version || guestInvitationVersion(pendingInvitation),
          ...(existing ? { personId: personId(existing) } : { createPerson: true }),
          changeReason: 'Guest identified while preparing the Sunday service attendance checklist',
        });
        if (result.error) throw result.error;
        // Linking retains the saved invitation's details; it does not record attendance.
        if (!existing) person = { id: result.data.person_id, first_name: result.data.first_name, last_name: result.data.last_name || '', member_status: 'guest', phone: result.data.phone };
        guestInvitations = guestInvitations.map(row => (row._id || row.id) === (pendingInvitation._id || pendingInvitation.id) ? result.data : row);
      } else if (!existing) {
        const duplicates = await peopleService.findDuplicates({ phone: quickAddData.phone.trim() || undefined });
        if (duplicates.error) throw new Error('Existing guests could not be checked. Try again before adding another record.');
        if (duplicates.data?.length) throw new Error('A person has this phone number. Choose their existing profile above.');
        const result = await peopleService.create({
          first_name: quickAddData.first_name.trim(), last_name: quickAddData.last_name.trim(),
          surname_status: quickAddData.last_name.trim() ? 'known' : 'missing',
          phone: quickAddData.phone.trim() || undefined, member_status: 'guest',
        });
        if (result.error) throw result.error;
        person = result.data;
      }
      checkInGuest(person, !existing && !pendingInvitation);
      quickAddData = { first_name: '', last_name: '', phone: '' };
    } catch (failure) {
      quickAddError = failure?.message || 'The guest could not be added';
    } finally { quickAddSaving = false; }
  }

  async function handleFileUpload(event) {
    const input = event.currentTarget;
    const files = [...(input.files || [])];
    if (!files.length) return;
    uploading = true;
    uploadProgress = 0;
    uploadError = null;
    try {
      const storageService = await import("$lib/services/storageService");
      for (const file of files) {
        const result = await storageService.uploadImage(file, { onProgress: (value) => (uploadProgress = value) });
        if (result.error) throw result.error;
        photos = [...photos, { id: result.data.id, url: result.data.previewUrl, isNew: true }];
      }
    } catch (uploadFailure) {
      uploadError = uploadFailure?.message || "Photos could not be uploaded";
    } finally {
      uploading = false;
      input.value = "";
    }
  }

  async function removePhoto(index) {
    const photo = photos[index];
    photos = photos.filter((_, photoIndex) => photoIndex !== index);
    if (!photo?.isNew) return;
    URL.revokeObjectURL(photo.url);
    const storageService = await import("$lib/services/storageService");
    const result = await storageService.deleteImage(photo.id);
    if (result.error) uploadError = "The removed upload could not be cleaned up. Try saving or contact an administrator.";
  }

  async function handleCancel() {
    const attendanceChanged = editVersion && JSON.stringify(buildAttendanceData(selectedPersonIds, attendanceMetadata)) !== initialAttendance;
    const hasUnsavedChanges = attendanceChanged || JSON.stringify(formData) !== initialFormSnapshot || photos.some((photo) => photo.isNew);
    if (hasUnsavedChanges && !window.confirm("Discard unsaved service changes?")) return;
    const pendingPhotos = photos.filter((photo) => photo.isNew);
    if (pendingPhotos.length) {
      const storageService = await import("$lib/services/storageService");
      const outcomes = await Promise.all(pendingPhotos.map((photo) => storageService.deleteImage(photo.id)));
      if (outcomes.some((outcome) => outcome.error)) {
        uploadError = "Some pending uploads could not be cleaned up. Please try again before closing.";
        return;
      }
      pendingPhotos.forEach((photo) => URL.revokeObjectURL(photo.url));
    }
    isOpen = false;
  }

  async function handleSubmit() {
    if (editPending || saving || quickAddSaving || loadingPeople || !attendanceDataLoaded) return;
    const setupErrors = validateServiceSetup(formData);
    if (Object.keys(setupErrors).length) {
      errors = setupErrors;
      activeStep = 1;
      return;
    }

    const countErrors = validateServiceCounts(resolvedCounts, namedSummary);
    if (Object.keys(countErrors).length) {
      errors = countErrors;
      activeStep = 3;
      return;
    }

    saving = true;
    errors = {};
    try {
      const servicesService = await import("$lib/services/servicesService");
      const result = await servicesService.record({
        ...(editingId ? { id: editingId, expectedRegisterVersion: editVersion } : { request_id: requestId }),
        service_date: formData.service_date,
        service_type: formData.service_type,
        service_time: formData.service_time || undefined,
        location: formData.location.trim() || undefined,
        sermon_topic: formData.sermon_topic.trim() || undefined,
        sermon_speaker: formData.sermon_speaker.trim() || undefined,
        notes: formData.notes.trim() || undefined,
        photoIds: photos.map((photo) => photo.id).filter(Boolean),
        ...resolvedCounts,
        attendanceData: buildAttendanceData(selectedPersonIds, attendanceMetadata),
      });
      if (result.error) throw result.error;
      photos.filter((photo) => photo.isNew).forEach((photo) => URL.revokeObjectURL(photo.url));
      onsave?.(result.data);
      isOpen = false;
    } catch (saveError) {
      errors = { submit: (typeof saveError?.data === "string" ? saveError.data : saveError?.message) || "The service record could not be saved" };
    } finally {
      saving = false;
    }
  }
</script>

<Modal bind:isOpen title={modalTitle} size="2xl" closable={false} closeOnBackdrop={false} closeOnEscape={false} {...restProps}>
  <form class="space-y-5" onsubmit={(event) => { event.preventDefault(); if (showQuickAdd) void handleQuickAdd(); else if (activeStep < 3) void goToStep(activeStep + 1); else void handleSubmit(); }}>
    <nav class="grid grid-cols-3 gap-2 rounded-xl border border-border bg-secondary/15 p-2" aria-label="Service recording steps">
      {#each steps as step (step.number)}
        <button
          type="button"
          class="flex min-w-0 items-center gap-3 rounded-lg px-3 py-2 text-left transition-colors {activeStep === step.number ? 'bg-card shadow-sm ring-1 ring-border' : 'hover:bg-secondary/40'}"
          aria-current={activeStep === step.number ? "step" : undefined}
          onclick={() => goToStep(step.number)}
        >
          <span class="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold {activeStep === step.number ? 'bg-primary text-primary-foreground' : activeStep > step.number ? 'bg-success/15 text-success' : 'bg-secondary text-muted-foreground'}">
            {activeStep > step.number ? "✓" : step.number}
          </span>
          <span class="min-w-0"><span class="block truncate text-sm font-medium text-foreground">{step.label}</span><span class="hidden truncate text-xs text-muted-foreground sm:block">{step.description}</span></span>
        </button>
      {/each}
    </nav>

    {#if errors.submit}
      <div class="rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive" role="alert">{errors.submit}</div>
    {/if}

    {#if editPending}
      {#if editLoadError}
        <div role="alert" class="text-sm text-destructive">{editLoadError}
          <div class="mt-2"><Button size="sm" variant="secondary" onclick={() => loadEdit(editingId, ++setupRequest)}>Retry attendance</Button></div>
        </div>
      {:else}
        <p role="status" class="text-sm text-muted-foreground">Loading saved service and attendance…</p>
      {/if}
    {:else if activeStep === 1}
      <section class="space-y-5" aria-labelledby="service-setup-title">
        <div><h3 id="service-setup-title" class="text-base font-semibold text-foreground">Set up the service</h3><p class="mt-1 text-sm text-muted-foreground">Start with the essentials. Attendance and outcomes come next.</p></div>

        {#if templateLoading}<p role="status" class="text-sm text-muted-foreground">Loading Sunday defaults…</p>{/if}
        {#if templateError}<div role="alert" class="text-sm text-destructive">{templateError}<div class="mt-2 flex gap-2"><Button size="sm" variant="secondary" onclick={() => loadTemplate(++setupRequest)}>Retry defaults</Button><Button size="sm" variant="ghost" onclick={() => templateError = ''}>Use blank setup</Button></div></div>{/if}
        {#if formData.service_type === 'sunday_service'}<p class="text-sm text-muted-foreground">Use the Sunday the service was held, even when entering attendance on Monday. New records start with the most recent Sunday; if it is already recorded, the next unrecorded Sunday is suggested.</p>{/if}
        {#if template && formData.service_type === 'sunday_service'}<p class="text-sm text-muted-foreground">Sunday defaults loaded · {usualIds.size} usual {usualIds.size === 1 ? 'person' : 'people'}. You can change the time or venue for this service.</p>{/if}
        <fieldset disabled={templateLoading} class="rounded-xl border border-border bg-card p-4">
          <div class="grid grid-cols-1 gap-4 md:grid-cols-3">
            <Input label="Service Date" type="date" bind:value={formData.service_date} onchange={invalidateAttendancePrefill} error={errors.service_date} required disabled={saving} />
            <Input label="Start Time" type="time" bind:value={formData.service_time} disabled={saving} />
            <Select label="Service Type" bind:value={formData.service_type} onchange={invalidateAttendancePrefill} options={serviceTypeOptions} error={errors.service_type} disabled={saving} />
          </div>
          <div class="mt-4"><Input label="Location" bind:value={formData.location} disabled={saving} placeholder="Main auditorium, hall, or venue" /></div>
        </fieldset>

        <div class="rounded-xl border border-border bg-card p-4">
          <div class="mb-4"><h4 class="text-sm font-semibold text-foreground">Message</h4><p class="mt-1 text-xs text-muted-foreground">Optional details that make the service easy to identify later.</p></div>
          <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
            <Input label="Sermon Topic" bind:value={formData.sermon_topic} disabled={saving} placeholder="e.g., Walking in Faith" />
            <Input label="Speaker" bind:value={formData.sermon_speaker} disabled={saving} placeholder="e.g., Pastor John" />
          </div>
        </div>
      </section>
    {:else if activeStep === 2}
      <section class="space-y-4" aria-labelledby="service-attendance-title">
        <div class="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div><h3 id="service-attendance-title" class="text-base font-semibold text-foreground">Record named attendance</h3><p class="mt-1 text-sm text-muted-foreground">{formData.service_type === "sunday_service" && mode === "create" ? "People confirmed for this Sunday start selected. Untick anyone who did not attend, and select anyone else who was there." : "Select the people who attended this service."} Saving records actual attendance. Confirm a first timer when you know this was their first visit; the final headcount can include unnamed attendees.</p></div>
          <div class="flex gap-4 rounded-lg bg-secondary/25 px-4 py-2 text-center">
            <div><p class="text-lg font-semibold text-foreground">{namedSummary.named}</p><p class="text-[11px] text-muted-foreground">Checked in</p></div>
            <div><p class="text-lg font-semibold text-info">{namedSummary.returningGuests}</p><p class="text-[11px] text-muted-foreground">Returning guests</p></div>
            <div><p class="text-lg font-semibold text-success">{namedSummary.firstTimers}</p><p class="text-[11px] text-muted-foreground">First timers</p></div>
          </div>
        </div>

        {#if errors.attendance}<div role="alert" class="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-warning">{errors.attendance}<div class="mt-2"><Button size="sm" variant="secondary" onclick={() => goToStep(2)} disabled={loadingPeople}>Retry attendance</Button></div></div>{/if}
        {#if confirmedLoadError}<div role="status" class="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-warning">{confirmedLoadError}</div>{/if}

        <div class="grid grid-cols-2 gap-1 rounded-lg bg-secondary/30 p-1 sm:grid-cols-4" aria-label="Attendance directory filters">
          {#each [...(mode === "create" && formData.service_type === "sunday_service" ? [["confirmed", `Confirmed (${confirmedIds.size})`]] : []), ...(formData.service_type === "sunday_service" && usualIds.size ? [["usual", "Usual people"]] : []), ...(formData.service_type === "sunday_service" ? [["invited", `Guests from Follow-up (${availableInvitations.length})`]] : []), ["members", "Members"], ["guests", "Non-member profiles"], ["contacts", "Outreach contacts"], ["all", "Everyone"]] as option}
            <button type="button" class="rounded-md px-3 py-2 text-xs font-medium transition-colors {attendeeFilter === option[0] ? 'bg-primary text-primary-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}" onclick={() => attendeeFilter = option[0]}>{option[1]}</button>
          {/each}
        </div>

        {#if attendeeFilter === "confirmed"}<p class="text-sm text-muted-foreground">Confirmed for {formData.service_date}. They start selected as a checklist; untick anyone who did not attend.</p>{:else if attendeeFilter === "usual"}<p class="text-sm text-muted-foreground">Your usual Sunday list. Select each person who is here.</p>{/if}
        {#if guestNotice}<p role="status" class="text-sm text-primary">{guestNotice}</p>{/if}
        <div class="flex flex-col gap-2 sm:flex-row">
          <div class="min-w-0 flex-1"><Input label="Search all people" bind:value={searchQuery} placeholder="Search by name..." disabled={saving || quickAddSaving} /></div>
          <Button variant="secondary" onclick={() => startGuest()} disabled={saving || quickAddSaving || loadingPeople || !attendanceDataLoaded}>+ Add first timer</Button>
        </div>
        {#if searchQuery.trim()}<p class="text-xs text-muted-foreground">Searching everyone, including guests and outreach contacts.</p>{/if}
        {#if attendeeFilter === 'invited' && !searchQuery.trim()}
          <p class="text-sm text-muted-foreground">Guests saved in Follow-up for {formData.service_date}. Select those who attended; tentative invitations start unselected.</p>
          {#each availableInvitations.filter(row => !row.person_id) as invitation (invitation._id || invitation.id)}
            <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3"><div><p class="text-sm font-medium">{guestInvitationName(invitation)}</p><p class="text-xs text-muted-foreground">{invitation.state === 'coming' ? 'Reported coming' : 'Tentative'} · {invitation.name_unknown ? 'Add their name in Follow-up, or link an existing person here.' : 'Link this saved invitation to a person for named attendance.'}</p></div><Button size="sm" variant="secondary" disabled={quickAddSaving} onclick={() => startGuest(invitation)}>Add to checklist</Button></div>
          {/each}
        {/if}

        {#if showQuickAdd}
          <div class="rounded-xl border border-primary/25 bg-primary/5 p-4">
            <div><h4 class="text-sm font-semibold text-foreground">{pendingInvitation ? 'Add guest from Follow-up' : 'Add a first timer'}</h4><p class="mt-1 text-xs text-muted-foreground">Choose an existing person or add a new guest with just a first name. They will appear on this checklist. Save the service to record attendance.</p></div>
            {#if quickAddError}<p class="mt-3 text-xs text-destructive" role="alert">{quickAddError}</p>{/if}
            <div class="mt-3"><SearchableSelect label="Existing guest or new person" bind:value={existingGuestId} disabled={quickAddSaving} placeholder="Search existing people by name, phone or email" options={[{ value: '', label: 'Add a new guest' }, ...people.filter(person => person.member_status !== 'archived').map(person => ({ value: personId(person), label: `${personName(person)}${person.phone ? ` · ${person.phone}` : ''}${person.email ? ` · ${person.email}` : ''}` }))]} /></div>
            {#if !existingGuestId && !pendingInvitation}<div class="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Input label="First Name" bind:value={quickAddData.first_name} required disabled={quickAddSaving} />
              <Input label="Last Name (optional)" bind:value={quickAddData.last_name} disabled={quickAddSaving} />
              <Input label="Phone" type="tel" bind:value={quickAddData.phone} disabled={quickAddSaving} />
            </div>{/if}
            {#if pendingInvitation && !existingGuestId}<p class="mt-3 text-sm">{pendingInvitation.person_id ? 'This invitation is now linked. Reopen the service to load the profile.' : pendingInvitation.name_unknown ? 'Choose their existing profile above. To create a new person, add their real name in Follow-up first.' : `Create a person using the saved details for ${guestInvitationName(pendingInvitation)}.`}</p>{/if}
            <div class="mt-3 flex gap-2"><Button size="sm" onclick={handleQuickAdd} loading={quickAddSaving} disabled={!existingGuestId && Boolean(pendingInvitation?.name_unknown || pendingInvitation?.person_id)}>Add and check in</Button><Button size="sm" variant="ghost" disabled={quickAddSaving} onclick={() => { showQuickAdd = false; quickAddError = null; }}>Cancel</Button></div>
          </div>
        {/if}

        <div class="max-h-[390px] overflow-y-auto rounded-xl border border-border bg-card p-2">
          {#if loadingPeople}
            <div class="flex min-h-52 items-center justify-center text-sm text-muted-foreground">Loading people…</div>
          {:else if filteredPeople().length === 0}
            <div class="flex min-h-52 flex-col items-center justify-center gap-2 text-sm text-muted-foreground"><p>{attendeeFilter === "confirmed" ? 'No one is confirmed for this Sunday yet.' : 'No people match this view.'}</p><button type="button" class="text-primary hover:underline" onclick={() => attendeeFilter = "all"}>Show everyone</button></div>
          {:else}
            <div class="grid grid-cols-1 gap-2 md:grid-cols-2">
              {#each filteredPeople() as person (personId(person))}
                {@const id = personId(person)}
                <article class="rounded-lg border p-2 transition-colors {selectedPersonIds.has(id) ? 'border-primary/30 bg-primary/5' : 'border-transparent hover:bg-secondary/25'}">
                  <button type="button" class="flex w-full items-center gap-3 rounded-md p-1 text-left" onclick={() => togglePerson(id)} aria-pressed={selectedPersonIds.has(id)}>
                    <span class="flex h-5 w-5 shrink-0 items-center justify-center rounded border {selectedPersonIds.has(id) ? 'border-primary bg-primary text-primary-foreground' : 'border-muted-foreground/60'}">{#if selectedPersonIds.has(id)}<svg class="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="3" d="M5 13l4 4L19 7" /></svg>{/if}</span>
                    <span class="min-w-0 flex-1"><span class="block truncate text-sm font-medium text-foreground">{personName(person)}</span><span class="block truncate text-xs text-muted-foreground">{journeyLabel(person)}</span></span>
                  </button>
                  {#if selectedPersonIds.has(id)}
                    <div class="mt-2 flex flex-wrap gap-1.5 border-t border-border/60 pl-9 pt-2" aria-label={`Attendance outcomes for ${personName(person)}`}>
                      <button type="button" class="rounded-full border px-2.5 py-1 text-[11px] font-medium {attendanceMetadata[id]?.gave_tithe ? 'border-success/40 bg-success/10 text-success' : 'border-border text-muted-foreground hover:text-foreground'}" aria-pressed={Boolean(attendanceMetadata[id]?.gave_tithe)} onclick={() => toggleMetadata(id, "gave_tithe")}>Tither</button>
                      <button type="button" class="rounded-full border px-2.5 py-1 text-[11px] font-medium {attendanceMetadata[id]?.made_salvation_decision ? 'border-warning/40 bg-warning/10 text-warning' : 'border-border text-muted-foreground hover:text-foreground'}" aria-pressed={Boolean(attendanceMetadata[id]?.made_salvation_decision)} onclick={() => toggleMetadata(id, "made_salvation_decision")}>Salvation decision</button>
                      <button type="button" class="rounded-full border px-2.5 py-1 text-[11px] font-medium {attendanceMetadata[id]?.explicit_first_visit ? 'border-success/40 bg-success/10 text-success' : 'border-border text-muted-foreground hover:text-foreground'}" aria-pressed={Boolean(attendanceMetadata[id]?.explicit_first_visit)} disabled={confirmedExistingIds.has(id)} onclick={() => toggleMetadata(id, "explicit_first_visit")}>Confirmed first timer</button>
                      {#if attendanceMetadata[id]?.first_timer && !attendanceMetadata[id]?.explicit_first_visit}<span class="rounded-full border border-border px-2.5 py-1 text-[11px] font-medium text-muted-foreground">First recorded visit</span>{/if}
                    </div>
                  {/if}
                </article>
              {/each}
            </div>
          {/if}
        </div>
      </section>
    {:else}
      <section class="space-y-5" aria-labelledby="service-review-title">
        <div class="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div><h3 id="service-review-title" class="text-base font-semibold text-foreground">Review and record outcomes</h3><p class="mt-1 text-sm text-muted-foreground">Confirm the complete headcount, including anyone who was not checked in by name.</p></div>
          <Button size="sm" variant="ghost" onclick={applyNamedTotals}>Use named totals</Button>
        </div>

        <div class="rounded-xl border border-border bg-secondary/15 p-4">
          <div class="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm"><span class="font-medium text-foreground">{formData.service_date}</span><span class="text-muted-foreground">{serviceTypeOptions.find((option) => option.value === formData.service_type)?.label}</span>{#if formData.sermon_topic}<span class="text-muted-foreground">{formData.sermon_topic}</span>{/if}</div>
        </div>

        <div class="rounded-xl border border-border bg-card p-4">
          <div class="mb-4"><h4 class="text-sm font-semibold text-foreground">Service totals</h4><p class="mt-1 text-xs text-muted-foreground">Blank fields use the named records as their starting value. Non-member attendance combines first-timer and returning-guest visits. Unnamed visits cannot be classified by visit history.</p></div>
          <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Input label="Total Attendance" type="number" min="0" step="1" bind:value={formData.total_attendance} error={errors.total_attendance} placeholder={String(namedSummary.named)} disabled={saving} />
            <Input label="Total non-member attendance" type="number" min="0" step="1" bind:value={formData.guests_count} error={errors.guests_count} placeholder={String(namedSummary.guests)} disabled={saving} />
            <Input label="Salvation Decisions" type="number" min="0" step="1" bind:value={formData.salvation_decisions} error={errors.salvation_decisions} placeholder={String(namedSummary.salvationDecisions)} disabled={saving} />
            <Input label="Tithers" type="number" min="0" step="1" bind:value={formData.tithers_count} error={errors.tithers_count} placeholder={String(namedSummary.tithers)} disabled={saving} />
          </div>
          <div class="mt-4 grid grid-cols-2 gap-3 rounded-lg bg-secondary/25 p-3 text-center sm:grid-cols-5">
            <div><p class="text-lg font-semibold text-foreground">{namedSummary.named}</p><p class="text-[11px] text-muted-foreground">Named</p></div>
            <div><p class="text-lg font-semibold text-foreground">{unlistedAttendance}</p><p class="text-[11px] text-muted-foreground">Unlisted</p></div>
            <div><p class="text-lg font-semibold text-info">{namedSummary.returningGuests}</p><p class="text-[11px] text-muted-foreground">Named returning guests</p></div>
            <div><p class="text-lg font-semibold text-success">{namedSummary.firstTimers}</p><p class="text-[11px] text-muted-foreground">Named first timers</p></div>
            <div><p class="text-lg font-semibold text-foreground">{resolvedCounts.guests_count}</p><p class="text-[11px] text-muted-foreground">All non-members</p></div>
          </div>
        </div>

        <details class="rounded-xl border border-border bg-card">
          <summary class="flex cursor-pointer items-center justify-between px-4 py-3 text-sm font-medium text-foreground"><span>Notes and photos</span><span class="text-xs text-muted-foreground">Optional · {photos.length} photos</span></summary>
          <div class="space-y-4 border-t border-border p-4">
            <div><label for="service-notes" class="mb-1.5 block text-sm font-medium text-foreground">Reflection from the day</label><p class="mb-2 text-xs text-muted-foreground">Capture the atmosphere, testimonies and moments you will want to remember later.</p><textarea id="service-notes" bind:value={formData.notes} rows="4" disabled={saving} class="w-full resize-none rounded-lg border border-border bg-secondary px-3 py-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-primary" placeholder="What made this service memorable? What happened, and how did the day feel?"></textarea></div>
            <div class="flex flex-wrap items-center justify-between gap-3"><div><p class="text-sm font-medium text-foreground">Service photos</p><p class="mt-1 text-xs text-muted-foreground">JPEG, PNG or WebP · maximum 10 MB each. Uploads are saved securely with this service.</p></div><label for="service-photo-upload" class="inline-flex h-9 cursor-pointer items-center rounded-lg border border-border bg-secondary px-3 text-xs font-medium text-foreground hover:bg-secondary/70">{uploading ? `Uploading ${uploadProgress}%…` : "Add photos"}</label><input id="service-photo-upload" class="sr-only" type="file" multiple accept="image/jpeg,image/png,image/webp" onchange={handleFileUpload} disabled={uploading || saving} /></div>
            {#if uploadError}<p class="text-xs text-destructive">{uploadError}</p>{/if}
            {#if photos.length}<div class="grid grid-cols-2 gap-3 sm:grid-cols-4">{#each photos as photo, index}<div class="group relative aspect-video overflow-hidden rounded-lg border border-border bg-secondary"><img src={photo.url} alt={`Service ${index + 1}`} class="h-full w-full object-cover" /><button type="button" class="absolute right-1.5 top-1.5 rounded-full bg-background/85 p-1 text-destructive opacity-0 shadow-sm transition-opacity group-hover:opacity-100" aria-label="Remove photo" onclick={() => removePhoto(index)}><svg class="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" /></svg></button></div>{/each}</div>{/if}
          </div>
        </details>
      </section>
    {/if}
  </form>

  {#snippet footer()}
    <div class="flex w-full items-center justify-between gap-3">
      <Button variant="ghost" onclick={handleCancel} disabled={saving || uploading || quickAddSaving}>Cancel</Button>
      <div class="flex gap-2">
        {#if activeStep > 1}<Button variant="secondary" onclick={() => goToStep(activeStep - 1)} disabled={saving}>Back</Button>{/if}
        {#if activeStep < 3}
          <Button onclick={() => goToStep(activeStep + 1)} disabled={editPending || saving || loadingPeople}>{activeStep === 1 ? "Continue to attendance" : "Review service"}</Button>
        {:else}
          <Button onclick={handleSubmit} loading={saving} disabled={quickAddSaving || loadingPeople || !attendanceDataLoaded}>{mode === "edit" ? "Save service record" : "Record service"}</Button>
        {/if}
      </div>
    </div>
  {/snippet}
</Modal>
