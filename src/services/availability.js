/**
 * availability.js — turns a weekly working-hours template into bookable
 * slots, and books them.
 *
 * This is the one place "is this business open, and is this particular
 * slot free" gets answered, for three callers: the dashboard's slot
 * preview, the dashboard's manual "book for a walk-in" form, and the
 * chatbot's booking tool (see ai.js). All three go through getAvailableSlots
 * / bookAppointment so they can never disagree about what counts as free.
 *
 * "Free" is the AND of three independent checks, in order from cheapest to
 * most expensive:
 *   1. Inside the account's configured working hours for that weekday.
 *   2. Not already claimed by another row in our own `appointments` table
 *      (this is what makes booking correct even when Google Calendar  (comming soon ) isn't
 *      connected, and is re-checked at booking time to close the race
 *      between "list slots" and "book slot").
 *   3. Not busy on the account's Google Calendar  (comming soon ), if one is connected
 *      (best-effort — see google-calendar.js; a Calendar outage never
 *      blocks a booking that the internal table would otherwise allow).
 */
const {
    getAvailabilitySettings, saveAvailabilitySettings, countOverlappingAppointments,
    listAppointments, createAppointment, updateAppointment, getAppointmentById, countAppointments,
    cancelAppointment: dbCancelAppointment,
    addCrmActivity, getCrmDealByPhone, updateCrmDeal, createCrmDeal, runSql
} = require('./database');
const { getBusyBlocks, createAppointmentEvent, cancelAppointmentEvent } = require('./google-calendar');
const { zonedWallTimeToUtc, utcToZonedParts, isValidTimeZone, formatInZone } = require('../utils/tz');
const { ValidationError, toSqliteUtc, assertHHMM, normalizeWorkingDays, LIMITS } = require('../utils/validate');

const DEFAULTS = {
    workingDays: [1, 2, 3, 4, 5], // Mon–Fri (0 = Sunday)
    startTime: '09:00',
    endTime: '18:00',
    slotDurationMinutes: 30,
    bufferMinutes: 0,
    timezone: 'Asia/Kolkata',
    bookingEnabled: false
};

const MIN_SLOT_MINUTES = 5;
const MAX_SLOT_MINUTES = 8 * 60;
const MAX_DAYS_AHEAD = 365;
const DEFAULT_DAYS_AHEAD = 7;
const DEFAULT_MAX_RESULTS = 8;
// Don't offer a slot starting less than this soon — gives a real business
// owner a moment's notice instead of "your appointment starts right now".
const MIN_LEAD_MINUTES = 15;

/** The account's saved weekly hours, or the built-in defaults if it has never configured any (see the availability_settings table comment in database.js). */
async function getSettings(userId) {
    const row = await getAvailabilitySettings(userId);
    if (!row) return { ...DEFAULTS };
    return {
        workingDays: String(row.working_days).split(',').map(Number).filter(n => Number.isInteger(n)),
        startTime: row.start_time,
        endTime: row.end_time,
        slotDurationMinutes: row.slot_duration_minutes,
        bufferMinutes: row.buffer_minutes,
        timezone: row.timezone,
        bookingEnabled: !!row.booking_enabled
    };
}

/** Validates and persists a new weekly template. Throws ValidationError on bad input. */
async function saveSettings(userId, input) {
    const workingDays = normalizeWorkingDays(input.workingDays, 'workingDays');
    const startTime = assertHHMM(input.startTime, 'startTime');
    const endTime = assertHHMM(input.endTime, 'endTime');

    const slotDurationMinutes = Number(input.slotDurationMinutes);
    if (!Number.isInteger(slotDurationMinutes) || slotDurationMinutes < MIN_SLOT_MINUTES || slotDurationMinutes > MAX_SLOT_MINUTES) {
        throw new ValidationError(`slotDurationMinutes must be an integer between ${MIN_SLOT_MINUTES} and ${MAX_SLOT_MINUTES}.`, 'slotDurationMinutes');
    }

    let bufferMinutes = input.bufferMinutes === undefined ? 0 : Number(input.bufferMinutes);
    if (!Number.isInteger(bufferMinutes) || bufferMinutes < 0 || bufferMinutes > MAX_SLOT_MINUTES) {
        throw new ValidationError('bufferMinutes must be a non-negative integer.', 'bufferMinutes');
    }

    const timezone = String(input.timezone || DEFAULTS.timezone).trim();
    if (!isValidTimeZone(timezone)) {
        throw new ValidationError(`"${timezone}" is not a recognized timezone.`, 'timezone');
    }

    const [startH, startM] = startTime.split(':').map(Number);
    const [endH, endM] = endTime.split(':').map(Number);
    if (endH * 60 + endM <= startH * 60 + startM) {
        throw new ValidationError('endTime must be after startTime.', 'endTime');
    }

    const bookingEnabled = !!input.bookingEnabled;

    await saveAvailabilitySettings(userId, { workingDays, startTime, endTime, slotDurationMinutes, bufferMinutes, timezone, bookingEnabled });
    return await getSettings(userId);
}

/** Every working-hours slot start/end (as UTC Date objects) over the specified date or next `daysAhead` days, before any busy/booked filtering. */
function generateCandidateSlots(settings, { date = null, daysAhead = DEFAULT_DAYS_AHEAD, now = new Date() } = {}) {
    const [startH, startM] = settings.startTime.split(':').map(Number);
    const [endH, endM] = settings.endTime.split(':').map(Number);
    const dayStartMin = startH * 60 + startM;
    const dayEndMin = endH * 60 + endM;
    const stepMin = settings.slotDurationMinutes + settings.bufferMinutes;
    const earliestStart = new Date(now.getTime() + MIN_LEAD_MINUTES * 60000);

    const slots = [];

    if (date && typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())) {
        const [y, m, d] = date.trim().split('-').map(Number);
        const dayAnchor = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
        const dayParts = utcToZonedParts(dayAnchor, settings.timezone);

        if (settings.workingDays.includes(dayParts.weekday)) {
            for (let minuteOfDay = dayStartMin; minuteOfDay + settings.slotDurationMinutes <= dayEndMin; minuteOfDay += stepMin) {
                const startUtc = zonedWallTimeToUtc(y, m, d, 0, minuteOfDay, settings.timezone);
                if (startUtc.getTime() < earliestStart.getTime()) continue;
                const endUtc = new Date(startUtc.getTime() + settings.slotDurationMinutes * 60000);
                slots.push({ startUtc, endUtc });
            }
        }
    } else {
        // Anchor on "today" in the business's own timezone, not the server's.
        const nowParts = utcToZonedParts(now, settings.timezone);

        for (let d = 0; d <= daysAhead; d++) {
            const dayAnchor = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day + d, 12, 0, 0));
            const dayParts = utcToZonedParts(dayAnchor, settings.timezone);

            if (!settings.workingDays.includes(dayParts.weekday)) continue;

            for (let minuteOfDay = dayStartMin; minuteOfDay + settings.slotDurationMinutes <= dayEndMin; minuteOfDay += stepMin) {
                const startUtc = zonedWallTimeToUtc(dayParts.year, dayParts.month, dayParts.day, 0, minuteOfDay, settings.timezone);
                if (startUtc.getTime() < earliestStart.getTime()) continue;
                const endUtc = new Date(startUtc.getTime() + settings.slotDurationMinutes * 60000);
                slots.push({ startUtc, endUtc });
            }
        }
    }

    slots.sort((a, b) => a.startUtc - b.startUtc);
    return slots;
}

function rangesOverlap(aStart, aEnd, bStart, bEnd) {
    return aStart < bEnd && aEnd > bStart;
}

/**
 * Live, bookable slots for the chosen date or the next `daysAhead` days:
 * working hours minus whatever's already booked internally and (best-effort)
 * busy on Google Calendar.
 */
async function getAvailableSlots(userId, { date = null, daysAhead = DEFAULT_DAYS_AHEAD, maxResults = null } = {}) {
    const days = Math.min(Math.max(1, Number(daysAhead) || DEFAULT_DAYS_AHEAD), MAX_DAYS_AHEAD);
    const settings = await getSettings(userId);
    const candidates = generateCandidateSlots(settings, { date, daysAhead: days });

    let isWorkingDay = true;
    if (date && typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())) {
        const [y, m, d] = date.trim().split('-').map(Number);
        const dayAnchor = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
        const dayParts = utcToZonedParts(dayAnchor, settings.timezone);
        isWorkingDay = settings.workingDays.includes(dayParts.weekday);
    }

    if (candidates.length === 0) return { settings, slots: [], isWorkingDay };

    const rangeStart = candidates[0].startUtc;
    const rangeEnd = candidates[candidates.length - 1].endUtc;

    const [busyBlocks, existing] = await Promise.all([
        getBusyBlocks(userId, rangeStart.toISOString(), rangeEnd.toISOString()),
        listAppointments(userId, {
            status: 'confirmed',
            fromAt: toSqliteUtc(rangeStart, 'from_at', true),
            toAt: toSqliteUtc(rangeEnd, 'to_at', true)
        })
    ]);

    const busy = busyBlocks.map(b => ({ start: new Date(b.start), end: new Date(b.end) }));
    const booked = existing.map(a => ({ start: new Date(a.start_at), end: new Date(a.end_at) }));

    const free = candidates.filter(slot => {
        const hitsBusy = busy.some(b => rangesOverlap(slot.startUtc, slot.endUtc, b.start, b.end));
        if (hitsBusy) return false;
        return !booked.some(b => rangesOverlap(slot.startUtc, slot.endUtc, b.start, b.end));
    });

    const limit = Number.isFinite(maxResults) && maxResults !== null
        ? maxResults
        : (date ? 100 : DEFAULT_MAX_RESULTS);

    return {
        settings,
        isWorkingDay,
        slots: free.slice(0, limit).map(s => ({
            startIso: s.startUtc.toISOString(),
            endIso: s.endUtc.toISOString(),
            label: formatInZone(s.startUtc, settings.timezone)
        }))
    };
}

/**
 * Re-validates and books a specific slot. Throws with `.code` set so callers
 * (the API route, the chatbot tool loop) can distinguish "bad input" from
 * "someone else took it" from "outside working hours".
 */
function isValidSlotBoundary(settings, start) {
    const parts = utcToZonedParts(start, settings.timezone);
    if (parts.second !== 0) return false;
    if (!settings.workingDays.includes(parts.weekday)) return false;

    const [startH, startM] = settings.startTime.split(':').map(Number);
    const [endH, endM] = settings.endTime.split(':').map(Number);
    const dayStartMin = startH * 60 + startM;
    const dayEndMin = endH * 60 + endM;
    const minuteOfDay = parts.hour * 60 + parts.minute;

    if (minuteOfDay < dayStartMin) return false;
    if (minuteOfDay + settings.slotDurationMinutes > dayEndMin) return false;

    const stepMin = settings.slotDurationMinutes + settings.bufferMinutes;
    return (minuteOfDay - dayStartMin) % stepMin === 0;
}

async function bookAppointment(userId, { phone, contactName = '', startIso, notes = '', source = 'chatbot' }) {
    if (!phone) throw new ValidationError('phone is required.', 'phone');
    let startStr = String(startIso || '').trim();
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(startStr)) {
        startStr += 'Z';
    }
    const start = new Date(startStr);
    if (isNaN(start.getTime())) {
        const err = new ValidationError('startIso is not a valid date/time.', 'startIso');
        err.code = 'INVALID_SLOT';
        throw err;
    }

    const settings = await getSettings(userId);
    const end = new Date(start.getTime() + settings.slotDurationMinutes * 60000);

    if (start.getTime() < Date.now()) {
        const err = new Error('That slot is in the past.');
        err.code = 'SLOT_IN_PAST';
        throw err;
    }

    if (!isValidSlotBoundary(settings, start)) {
        const err = new Error('That is not one of the available appointment slots.');
        err.code = 'INVALID_SLOT';
        throw err;
    }

    if ((await countAppointments(userId)) >= LIMITS.MAX_APPOINTMENTS_PER_USER) {
        const err = new Error(`You've reached the limit of ${LIMITS.MAX_APPOINTMENTS_PER_USER} appointments. Cancel some old ones before booking more.`);
        err.code = 'APPOINTMENT_LIMIT';
        throw err;
    }

    const startSql = toSqliteUtc(start, 'start_at', true);
    const endSql = toSqliteUtc(end, 'end_at', true);

    if ((await countOverlappingAppointments(userId, startSql, endSql)) > 0) {
        const err = new Error('That slot was just booked by someone else. Please pick another.');
        err.code = 'SLOT_TAKEN';
        throw err;
    }

    const busy = await getBusyBlocks(userId, start.toISOString(), end.toISOString());
    if (busy.length > 0) {
        const err = new Error('That slot conflicts with an existing calendar event.');
        err.code = 'SLOT_TAKEN';
        throw err;
    }

    const trimmedNotes = String(notes || '').slice(0, LIMITS.APPOINTMENT_NOTES);

    const calendarEventId = await createAppointmentEvent(userId, {
        phone, contactName, startIso: start.toISOString(), endIso: end.toISOString(), notes: trimmedNotes
    });

    const appointment = await createAppointment(userId, {
        phone, contactName, startAt: startSql, endAt: endSql, source, notes: trimmedNotes, calendarEventId
    });

    if (!appointment) {
        if (calendarEventId) await cancelAppointmentEvent(userId, calendarEventId);
        const err = new Error('That slot was just booked by someone else. Please pick another.');
        err.code = 'SLOT_TAKEN';
        throw err;
    }

    // Sync with CRM deal and activities
    try {
        // If customer already has prior confirmed appointments, mark them as rescheduled
        const priorConfirmed = await listAppointments(userId, { phone, status: 'confirmed' });
        for (const prior of priorConfirmed) {
            if (prior.id !== appointment.id) {
                await runSql("UPDATE appointments SET status = 'rescheduled' WHERE user_id = $1 AND id = $2", [userId, prior.id]);
                if (prior.calendar_event_id) {
                    await cancelAppointmentEvent(userId, prior.calendar_event_id).catch(() => {});
                }
            }
        }

        await addCrmActivity(
            userId,
            phone,
            'system',
            `Appointment booked for ${formatInZone(start, settings.timezone)} (${source})${trimmedNotes ? `: ${trimmedNotes}` : ''}`
        );
        const existingDeal = await getCrmDealByPhone(userId, phone);
        if (existingDeal) {
            await updateCrmDeal(userId, existingDeal.id, {
                next_followup_at: startSql,
                stage: ['new', 'contacted'].includes(existingDeal.stage) ? 'qualified' : existingDeal.stage
            });
        } else {
            await createCrmDeal(userId, {
                phone,
                contactName,
                stage: 'qualified',
                dealValue: 0,
                source: source === 'chatbot' ? 'whatsapp (AI)' : 'dashboard (appointment)',
                notes: trimmedNotes,
                nextFollowupAt: startSql
            });
        }
    } catch (crmErr) {
        console.warn('⚠️ Could not sync appointment to CRM (non-fatal):', crmErr.message);
    }

    try {
        const { scheduleAutoAnalysis } = require('./lead-analyzer');
        await scheduleAutoAnalysis(userId, phone);
    } catch (schedErr) {
        // non-fatal
    }

    return appointment;
}

/** Cancels an appointment and best-effort removes its calendar event. Accepts id or { id, phone }. Returns the cancelled row, or null if it didn't exist. */
async function cancelAppointment(userId, idOrOpts) {
    let id = null;
    let phone = null;
    if (typeof idOrOpts === 'object' && idOrOpts !== null) {
        id = idOrOpts.id || null;
        phone = idOrOpts.phone || null;
    } else {
        id = idOrOpts;
    }

    if (!id && phone) {
        const appts = await listAppointments(userId, { phone, status: 'confirmed' });
        if (appts.length > 0) {
            // Pick upcoming confirmed appointment (or most recent)
            appts.sort((a, b) => new Date(a.start_at) - new Date(b.start_at));
            id = appts[0].id;
        }
    }

    if (!id) return null;

    const row = await dbCancelAppointment(userId, id);
    if (row) {
        if (row.calendar_event_id) {
            await cancelAppointmentEvent(userId, row.calendar_event_id);
        }
        try {
            await addCrmActivity(userId, row.phone, 'system', `Appointment on ${row.start_at} was cancelled`);
            const { scheduleAutoAnalysis } = require('./lead-analyzer');
            await scheduleAutoAnalysis(userId, row.phone);
        } catch (e) {
            // non-fatal
        }
    }
    return row;
}

/** Reschedules an existing confirmed appointment to a new slot. */
async function rescheduleAppointment(userId, { id = null, phone = null, newStartIso, notes = '', source = 'chatbot' }) {
    let target = null;
    if (id) {
        target = await getAppointmentById(userId, id);
    } else if (phone) {
        const appts = await listAppointments(userId, { phone, status: 'confirmed', limit: 1 });
        target = appts[0] || null;
    }
    if (!target || target.status !== 'confirmed') {
        const err = new Error('No confirmed appointment found to reschedule.');
        err.code = 'NO_APPOINTMENT';
        throw err;
    }

    let startStr = String(newStartIso || '').trim();
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(startStr)) {
        startStr += 'Z';
    }
    const start = new Date(startStr);
    if (isNaN(start.getTime())) {
        const err = new ValidationError('newStartIso is not a valid date/time.', 'newStartIso');
        err.code = 'INVALID_SLOT';
        throw err;
    }

    const settings = await getSettings(userId);
    const end = new Date(start.getTime() + settings.slotDurationMinutes * 60000);

    if (start.getTime() < Date.now()) {
        const err = new Error('That slot is in the past.');
        err.code = 'SLOT_IN_PAST';
        throw err;
    }

    if (!isValidSlotBoundary(settings, start)) {
        const err = new Error('That is not one of the available appointment slots.');
        err.code = 'INVALID_SLOT';
        throw err;
    }

    const startSql = toSqliteUtc(start, 'start_at', true);
    const endSql = toSqliteUtc(end, 'end_at', true);

    if ((await countOverlappingAppointments(userId, startSql, endSql, target.id)) > 0) {
        const err = new Error('That slot was just booked by someone else. Please pick another.');
        err.code = 'SLOT_TAKEN';
        throw err;
    }

    const busy = await getBusyBlocks(userId, start.toISOString(), end.toISOString());
    if (busy.length > 0) {
        const err = new Error('That slot conflicts with an existing calendar event.');
        err.code = 'SLOT_TAKEN';
        throw err;
    }

    // Cancel old calendar event and create new one (best-effort)
    if (target.calendar_event_id) {
        await cancelAppointmentEvent(userId, target.calendar_event_id);
    }
    const trimmedNotes = notes ? String(notes).slice(0, LIMITS.APPOINTMENT_NOTES) : target.notes;
    const calendarEventId = await createAppointmentEvent(userId, {
        phone: target.phone,
        contactName: target.contact_name,
        startIso: start.toISOString(),
        endIso: end.toISOString(),
        notes: trimmedNotes
    });

    // 1. Mark target (old appointment) as rescheduled
    await runSql("UPDATE appointments SET status = 'rescheduled' WHERE user_id = $1 AND id = $2", [userId, target.id]);

    // 2. Insert new appointment with confirmed status
    const newAppointment = await createAppointment(userId, {
        phone: target.phone,
        contactName: target.contact_name,
        startAt: startSql,
        endAt: endSql,
        source,
        notes: trimmedNotes,
        calendarEventId
    });

    if (!newAppointment) {
        if (calendarEventId) await cancelAppointmentEvent(userId, calendarEventId);
        // Rollback target status if new booking failed
        await runSql("UPDATE appointments SET status = 'confirmed' WHERE user_id = $1 AND id = $2", [userId, target.id]);
        const err = new Error('That slot was just booked by someone else. Please pick another.');
        err.code = 'SLOT_TAKEN';
        throw err;
    }

    // Sync CRM activity and followup date
    try {
        await addCrmActivity(
            userId,
            target.phone,
            'system',
            `Appointment rescheduled from ${target.start_at} to ${formatInZone(start, settings.timezone)} (${source})${trimmedNotes ? `: ${trimmedNotes}` : ''}`
        );
        const existingDeal = await getCrmDealByPhone(userId, target.phone);
        if (existingDeal) {
            await updateCrmDeal(userId, existingDeal.id, {
                next_followup_at: startSql
            });
        }
    } catch (crmErr) {
        console.warn('⚠️ Could not sync rescheduled appointment to CRM (non-fatal):', crmErr.message);
    }

    try {
        const { scheduleAutoAnalysis } = require('./lead-analyzer');
        await scheduleAutoAnalysis(userId, target.phone);
    } catch (schedErr) {
        // non-fatal
    }

    return newAppointment;
}

module.exports = {
    DEFAULTS,
    getSettings,
    saveSettings,
    getAvailableSlots,
    bookAppointment,
    cancelAppointment,
    rescheduleAppointment
};
