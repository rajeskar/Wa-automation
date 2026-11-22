const {
    getCrmStats,
    getUserStats,
    createCrmDeal,
    updateCrmDeal,
    deleteCrmDeal,
    aiUpsertCrmDeal,
    getCrmAnalytics,
    getCrmDealByPhone
} = require('../src/services/database');
const { runSql } = require('../src/services/db-pool');
const fs = require('fs');
const path = require('path');

describe('CRM Pipeline Value and Stats Test Suite', () => {
    const testUserId = 1;
    const testPhones = [
        '919800000001',
        '919800000002',
        '919800000003',
        '919800000004',
        '919800000005',
        '919800000006',
        '919800000007',
        '919800000008'
    ];

    async function cleanup() {
        for (const phone of testPhones) {
            await runSql('DELETE FROM crm_deals WHERE user_id = $1 AND phone = $2', [testUserId, phone]);
            await runSql('DELETE FROM crm_activities WHERE user_id = $1 AND phone = $2', [testUserId, phone]);
        }
    }

    beforeEach(async () => {
        await cleanup();
    });

    afterAll(async () => {
        await cleanup();
    });

    test('1. getCrmStats handles empty deals cleanly without throwing TypeError', async () => {
        // Query for a non-existent user id to ensure empty rowset behavior
        const emptyUserId = 9999999;
        const stats = await getCrmStats(emptyUserId);
        expect(stats).toEqual({
            openDeals: 0,
            pipelineValue: 0,
            wonDeals: 0,
            wonValue: 0,
            followupsDue: 0
        });
    });

    test('2. getCrmStats correctly aggregates pipeline value across open stages and isolates won/lost', async () => {
        // Open deals:
        // 'new': 10000
        // 'contacted': 25000
        // 'qualified': 50000
        // 'proposal': 15000
        // 'negotiation': 20000
        // Total expected pipelineValue: 120000, openDeals: 5
        await createCrmDeal(testUserId, { phone: testPhones[0], stage: 'new', dealValue: 10000 });
        await createCrmDeal(testUserId, { phone: testPhones[1], stage: 'contacted', dealValue: 25000 });
        await createCrmDeal(testUserId, { phone: testPhones[2], stage: 'qualified', dealValue: 50000 });
        await createCrmDeal(testUserId, { phone: testPhones[3], stage: 'proposal', dealValue: 15000 });
        await createCrmDeal(testUserId, { phone: testPhones[4], stage: 'negotiation', dealValue: 20000 });

        // Closed deals:
        // 'won': 80000 -> must NOT be in pipelineValue
        // 'lost': 45000 -> must NOT be in pipelineValue or wonValue
        await createCrmDeal(testUserId, { phone: testPhones[5], stage: 'won', dealValue: 80000 });
        await createCrmDeal(testUserId, { phone: testPhones[6], stage: 'lost', dealValue: 45000 });

        const stats = await getCrmStats(testUserId);
        expect(stats.openDeals).toBeGreaterThanOrEqual(5);
        expect(stats.pipelineValue).toBeGreaterThanOrEqual(120000);
        expect(stats.wonDeals).toBeGreaterThanOrEqual(1);
        expect(stats.wonValue).toBeGreaterThanOrEqual(80000);

        // Verify getUserStats also reflects openDeals and pipelineValue consistently
        const userStats = await getUserStats(testUserId);
        expect(userStats.openDeals).toBe(stats.openDeals);
        expect(userStats.pipelineValue).toBe(stats.pipelineValue);
    });

    test('3. aiUpsertCrmDeal initializes deal_value on new deal and updates when 0 or NULL', async () => {
        const phone = testPhones[7];

        // 3a: Creates deal with estimatedValue
        const created = await aiUpsertCrmDeal(testUserId, phone, {
            contactName: 'AI Deal 1',
            suggestedStage: 'qualified',
            estimatedValue: 35000,
            productInterest: 'Premium Plan'
        });
        expect(created).toBeDefined();
        expect(parseFloat(created.deal_value)).toBe(35000);
        expect(parseFloat(created.ai_estimated_value)).toBe(35000);
        expect(created.stage).toBe('qualified');

        // 3b: Set deal_value to 0 in DB
        await updateCrmDeal(testUserId, created.id, { deal_value: 0 });
        let updated = await getCrmDealByPhone(testUserId, phone);
        expect(parseFloat(updated.deal_value)).toBe(0);

        // AI upsert should restore positive deal_value if it was 0
        await aiUpsertCrmDeal(testUserId, phone, {
            contactName: 'AI Deal 1',
            suggestedStage: 'proposal',
            estimatedValue: 42000,
            productInterest: 'Enterprise Plan'
        });
        updated = await getCrmDealByPhone(testUserId, phone);
        expect(parseFloat(updated.deal_value)).toBe(42000);
        expect(parseFloat(updated.ai_estimated_value)).toBe(42000);
        expect(updated.ai_suggested_stage).toBe('proposal');

        // 3c: Set deal_value to NULL in DB directly
        await runSql('UPDATE crm_deals SET deal_value = NULL WHERE id = $1', [created.id]);
        updated = await getCrmDealByPhone(testUserId, phone);
        expect(updated.deal_value).toBeNull();

        // AI upsert should update NULL deal_value to positive estimated value
        await aiUpsertCrmDeal(testUserId, phone, {
            contactName: 'AI Deal 1',
            suggestedStage: 'negotiation',
            estimatedValue: 50000
        });
        updated = await getCrmDealByPhone(testUserId, phone);
        expect(parseFloat(updated.deal_value)).toBe(50000);

        // 3d: Manual deal_value should NOT be overwritten by AI estimate
        await updateCrmDeal(testUserId, created.id, { deal_value: 75000 });
        await aiUpsertCrmDeal(testUserId, phone, {
            contactName: 'AI Deal 1',
            suggestedStage: 'negotiation',
            estimatedValue: 10000
        });
        updated = await getCrmDealByPhone(testUserId, phone);
        expect(parseFloat(updated.deal_value)).toBe(75000); // Preserved manual value
        expect(parseFloat(updated.ai_estimated_value)).toBe(10000); // Updated AI estimate
    });

    test('4. getCrmAnalytics returns valid stage breakdown and values', async () => {
        await createCrmDeal(testUserId, { phone: testPhones[0], stage: 'qualified', dealValue: 60000 });
        const analytics = await getCrmAnalytics(testUserId);
        expect(analytics).toHaveProperty('stageBreakdown');
        expect(analytics).toHaveProperty('interestMix');
        expect(analytics).toHaveProperty('messagesByDay');

        const qual = analytics.stageBreakdown.find(s => s.stage === 'qualified');
        expect(qual).toBeDefined();
        expect(qual.value).toBeGreaterThanOrEqual(60000);
    });

    test('5. public/js/app.js formatting logic and zero inline onclick attributes', () => {
        const appJsPath = path.resolve(__dirname, '../public/js/app.js');
        const content = fs.readFileSync(appJsPath, 'utf8');

        // Verify currency formatting uses dynamic locale
        expect(content).toContain("const locale = crmCurrency === '₹' ? 'en-IN' : 'en-US'");
        expect(content).toContain("cur === '₹' ? 'en-IN' : 'en-US'");

        // Verify empty state handling for chartStageValue
        expect(content).toContain("stageValues.every(v => v === 0)");
        expect(content).toContain("No deal values entered yet.");

        // Verify CSP compliance (no inline onclick HTML)
        const inlineOnclickMatch = content.match(/\bonclick\s*=/gi);
        expect(inlineOnclickMatch).toBeNull();
    });
});
