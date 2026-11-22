const { normalizeAnalysis, analyzeAllConversations } = require('../src/services/lead-analyzer');
const {
    saveLeadAnalysis, getLeadAnalysis, getLeadAnalyses, getLeadStats,
    countConversationMessages, logMessage,
    createAppointment, listAppointments, aiUpsertCrmDeal, getCrmDealByPhone
} = require('../src/services/database');
const { rescheduleAppointment, bookAppointment, getAvailableSlots, saveSettings } = require('../src/services/availability');
const { query, runSql } = require('../src/services/db-pool');
const express = require('express');
const request = require('supertest');

describe('Lead Analysis Test Suite', () => {
    const testUserId = 1;
    const testPhone = '919999999999';

    beforeAll(async () => {
        // Clean test tenant data
        await runSql('DELETE FROM lead_analysis WHERE user_id = $1 AND phone = $2', [testUserId, testPhone]);
        await runSql('DELETE FROM messages WHERE user_id = $1 AND phone = $2', [testUserId, testPhone]);
        await runSql('DELETE FROM contacts WHERE user_id = $1 AND phone = $2', [testUserId, testPhone]);
        await runSql('DELETE FROM crm_deals WHERE user_id = $1 AND phone = $2', [testUserId, testPhone]);
        await runSql('DELETE FROM appointments WHERE user_id = $1 AND phone = $2', [testUserId, testPhone]);
    });

    afterAll(async () => {
        await runSql('DELETE FROM lead_analysis WHERE user_id = $1 AND phone = $2', [testUserId, testPhone]);
        await runSql('DELETE FROM messages WHERE user_id = $1 AND phone = $2', [testUserId, testPhone]);
        await runSql('DELETE FROM contacts WHERE user_id = $1 AND phone = $2', [testUserId, testPhone]);
        await runSql('DELETE FROM crm_deals WHERE user_id = $1 AND phone = $2', [testUserId, testPhone]);
        await runSql('DELETE FROM appointments WHERE user_id = $1 AND phone = $2', [testUserId, testPhone]);
    });

    describe('1. Normalization & Sanitization', () => {
        test('normalizes valid lead analysis data correctly', () => {
            const raw = {
                summary: 'Customer wants bulk pricing for software',
                interest_status: 'interested',
                interest_score: 85,
                sentiment: 'positive',
                issue_category: 'pricing',
                issues: ['Needs 50 seats discount', 'Delivery schedule'],
                priority: 'high',
                priority_reason: 'Ready to purchase this week',
                next_action: 'Send corporate quote',
                product_interest: 'Enterprise Plan',
                estimated_value: 50000,
                suggested_stage: 'proposal',
                is_sales_conversation: true
            };
            const result = normalizeAnalysis(raw, 25, 'Acme Corp');
            expect(result.contactName).toBe('Acme Corp');
            expect(result.interestStatus).toBe('interested');
            expect(result.priority).toBe('high');
            expect(result.interestScore).toBe(85);
            expect(result.estimatedValue).toBe(50000);
            expect(result.suggestedStage).toBe('proposal');
            expect(result.issues).toHaveLength(2);
            expect(result.messageCount).toBe(25);
        });

        test('safely clamps scores, handles invalid enums, and bounds text lengths', () => {
            const raw = {
                summary: 'x'.repeat(3000),
                interest_status: 'SUPER_INTERESTED',
                interest_score: 999,
                priority: 'URGENT',
                suggested_stage: 'UNKNOWN_STAGE',
                estimated_value: -500,
                issues: ['problem 1']
            };
            const result = normalizeAnalysis(raw, 5, '');
            expect(result.summary.length).toBe(2000);
            expect(result.interestStatus).toBe('unclear');
            expect(result.priority).toBe('low');
            expect(result.suggestedStage).toBe('new');
            expect(result.interestScore).toBe(100);
            expect(result.estimatedValue).toBe(0);
        });
    });

    describe('2. Persistence & Non-Destructive Contact Name Updates', () => {
        test('saving lead analysis preserves existing contact name if subsequent analysis passes empty name', async () => {
            // First analysis with known contact name
            await saveLeadAnalysis(testUserId, testPhone, {
                contactName: 'Known Name',
                summary: 'Initial analysis',
                interestStatus: 'interested',
                interestScore: 70,
                sentiment: 'positive',
                issueCategory: 'general',
                issues: ['none'],
                priority: 'medium',
                priorityReason: 'Interested buyer',
                nextAction: 'Call tomorrow',
                messageCount: 5
            });

            let lead = await getLeadAnalysis(testUserId, testPhone);
            expect(lead).toBeDefined();
            expect(lead.contact_name).toBe('Known Name');

            // Re-analysis where contactName was not available (empty string)
            await saveLeadAnalysis(testUserId, testPhone, {
                contactName: '',
                summary: 'Updated analysis',
                interestStatus: 'interested',
                interestScore: 80,
                sentiment: 'positive',
                issueCategory: 'pricing',
                issues: ['discount inquiry'],
                priority: 'high',
                priorityReason: 'Follow-up inquiry',
                nextAction: 'Send updated proposal',
                messageCount: 10
            });

            lead = await getLeadAnalysis(testUserId, testPhone);
            // Must NOT have wiped 'Known Name' with ''
            expect(lead.contact_name).toBe('Known Name');
            expect(lead.summary).toBe('Updated analysis');
            expect(lead.message_count).toBe(10);
            expect(lead.priority).toBe('high');
        });

        test('getLeadStats aggregates correctly and safely handles empty or populated stats', async () => {
            const stats = await getLeadStats(testUserId);
            expect(stats.total).toBeGreaterThanOrEqual(1);
            expect(stats.interested).toBeGreaterThanOrEqual(1);
            expect(typeof stats.highPriority).toBe('number');
            expect(typeof stats.notInterested).toBe('number');

            const emptyStats = await getLeadStats(999999);
            expect(emptyStats).toEqual({
                total: 0,
                interested: 0,
                notInterested: 0,
                highPriority: 0
            });
        });
    });

    describe('3. Message Count & Conversation Query Contract', () => {
        test('countConversationMessages returns true total count regardless of transcript fetch cap', async () => {
            // Insert 85 messages to simulate conversation exceeding MAX_TRANSCRIPT_MESSAGES (80)
            const insertValues = [];
            for (let i = 1; i <= 85; i++) {
                insertValues.push(`(${testUserId}, '${testPhone}', 'Message ${i}', 'incoming')`);
            }
            await query(`INSERT INTO messages (user_id, phone, body, direction) VALUES ${insertValues.join(', ')}`);

            const total = await countConversationMessages(testUserId, testPhone);
            expect(total).toBe(85);

            // Re-save lead analysis with true total message count
            await saveLeadAnalysis(testUserId, testPhone, {
                contactName: 'Known Name',
                summary: '85 messages analyzed',
                interestStatus: 'interested',
                interestScore: 90,
                sentiment: 'positive',
                issueCategory: 'sales',
                issues: [],
                priority: 'high',
                priorityReason: 'Active customer',
                nextAction: 'Finalize order',
                messageCount: total
            });

            const lead = await getLeadAnalysis(testUserId, testPhone);
            expect(lead.message_count).toBe(85);
            // Verify message_count >= total (85 >= 85), preventing infinite "Awaiting Analysis" loop
            expect(lead.message_count >= total).toBe(true);
        });
    });

    describe('4. API Route: Filter Isolation for Pending Leads', () => {
        const app = express();
        app.use(express.json());
        app.use((req, res, next) => {
            req.user = { id: testUserId, role: 'user', status: 'active', wa_enabled: 1 };
            next();
        });
        app.use('/api', require('../src/routes/api'));
        app.use(require('../src/utils/errors').errorHandler);

        test('GET /api/leads with interest filter does not corrupt pending leads count', async () => {
            // Lead is already analyzed with message_count = 85
            const resAll = await request(app).get('/api/leads');
            expect(resAll.status).toBe(200);
            expect(resAll.body.success).toBe(true);
            const pendingAll = resAll.body.data.pending;
            expect(pendingAll.some(p => p.phone === testPhone)).toBe(false);

            // Filter for an interest that doesn't match this lead
            const resFiltered = await request(app).get('/api/leads?interest=not_interested');
            expect(resFiltered.status).toBe(200);
            expect(resFiltered.body.success).toBe(true);
            expect(resFiltered.body.data.leads).toHaveLength(0);

            // Pending leads MUST NOT falsely include testPhone just because it was filtered out of the leads list
            const pendingFiltered = resFiltered.body.data.pending;
            expect(pendingFiltered.some(p => p.phone === testPhone)).toBe(false);
        });
    });

    describe('5. Appointment-Aware Conversation Analysis & CRM Integration', () => {
        test('listAppointments filters by phone properly', async () => {
            const startAt = new Date(Date.now() + 86400000).toISOString();
            const endAt = new Date(Date.now() + 86400000 + 1800000).toISOString();
            await createAppointment(testUserId, {
                phone: testPhone,
                contactName: 'Test Contact',
                startAt,
                endAt,
                notes: 'Consultation booking'
            });

            const userAppts = await listAppointments(testUserId, { phone: testPhone });
            expect(userAppts.length).toBeGreaterThanOrEqual(1);
            expect(userAppts[0].phone).toBe(testPhone);

            const otherAppts = await listAppointments(testUserId, { phone: '918888888888' });
            expect(otherAppts.every(a => a.phone === '918888888888')).toBe(true);
        });

        test('aiUpsertCrmDeal sets and updates nextFollowupAt from appointment', async () => {
            const followupTime = new Date(Date.now() + 172800000).toISOString();
            await aiUpsertCrmDeal(testUserId, testPhone, {
                contactName: 'Appointment Lead',
                suggestedStage: 'qualified',
                estimatedValue: 25000,
                productInterest: 'Service A',
                nextFollowupAt: followupTime
            });

            const deal = await getCrmDealByPhone(testUserId, testPhone);
            expect(deal).toBeDefined();
            expect(deal.stage).toBe('qualified');
            expect(new Date(deal.next_followup_at).toISOString()).toBe(new Date(followupTime).toISOString());
        });

        test('rescheduleAppointment successfully moves appointment and updates CRM followup', async () => {
            await saveSettings(testUserId, {
                workingDays: [0, 1, 2, 3, 4, 5, 6],
                startTime: '09:00',
                endTime: '20:00',
                slotDurationMinutes: 30,
                bufferMinutes: 0,
                timezone: 'Asia/Kolkata',
                bookingEnabled: true
            });

            const { slots } = await getAvailableSlots(testUserId, { daysAhead: 14, maxResults: 10 });
            expect(slots.length).toBeGreaterThanOrEqual(2);

            const initialSlot = slots[0];
            const appt = await bookAppointment(testUserId, {
                phone: testPhone,
                contactName: 'Reschedule User',
                startIso: initialSlot.startIso,
                notes: 'Initial slot'
            });
            expect(appt).toBeDefined();

            // Reschedule to second slot
            const newSlot = slots[1];
            const rescheduled = await rescheduleAppointment(testUserId, {
                id: appt.id,
                newStartIso: newSlot.startIso,
                notes: 'Rescheduled time'
            });
            expect(rescheduled).toBeDefined();
            expect(new Date(rescheduled.start_at).toISOString()).toBe(new Date(newSlot.startIso).toISOString());

            // Check CRM deal followup was updated
            const deal = await getCrmDealByPhone(testUserId, testPhone);
            expect(deal).toBeDefined();
            expect(new Date(deal.next_followup_at).toISOString()).toBe(new Date(newSlot.startIso).toISOString());

            // Check that the old appointment is now marked 'rescheduled' instead of staying 'confirmed'
            const rescheduledAppts = await listAppointments(testUserId, { phone: testPhone, status: 'rescheduled' });
            expect(rescheduledAppts.some(a => a.id === appt.id)).toBe(true);

            // Verify API returns formattedStart and isPast
            const app = express();
            app.use(express.json());
            app.use((req, res, next) => {
                req.user = { id: testUserId, role: 'user', status: 'active', wa_enabled: 1 };
                next();
            });
            app.use('/api/appointments', require('../src/routes/appointments'));
            const apptRes = await request(app).get('/api/appointments');
            expect(apptRes.status).toBe(200);
            const foundResched = apptRes.body.data.appointments.find(a => a.id === appt.id);
            expect(foundResched).toBeDefined();
            expect(foundResched.status).toBe('rescheduled');
            expect(foundResched).toHaveProperty('formattedStart');
            expect(foundResched).toHaveProperty('isPast');
        });
    });
});
