const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function createModelsComponent() {
    const source = fs.readFileSync(
        path.join(__dirname, '../public/js/components/models.js'),
        'utf8'
    );
    const context = {
        window: { Components: {} }
    };

    vm.runInNewContext(source, context);
    return context.window.Components.models();
}

function runTests() {
    const component = createModelsComponent();
    assert.equal(
        component.getQuotaBarStyle(61),
        'width: 61%; background-image: var(--quota-safe-grad)'
    );
    assert.equal(
        component.getQuotaBarStyle(60),
        'width: 60%; background-image: var(--quota-mod-grad)'
    );
    assert.equal(
        component.getQuotaBarStyle(30),
        'width: 30%; background-image: var(--quota-warn-grad)'
    );
    assert.equal(
        component.getQuotaBarStyle(15),
        'width: 15%; background-image: var(--quota-danger-grad)'
    );
    assert.equal(
        component.getQuotaBarStyle('invalid'),
        'width: 0%; background-image: var(--quota-danger-grad)'
    );

    const stores = { settings: {} };
    const context = {
        window: {},
        document: { addEventListener: (_, init) => init() },
        Alpine: { store: (name, value) => value ? (stores[name] = value) : stores[name] }
    };
    for (const file of ['utils.js', 'data-store.js']) {
        vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js', file), 'utf8'), context);
    }
    const model = 'gemini-3-flash';
    stores.data.models = [model];
    stores.data.accounts = [0.441231, 0.441236].map((remainingFraction, i) => ({
        email: `user${i}@example.com`, limits: { [model]: { remainingFraction } }
    }));
    stores.data.computeQuotaRows();
    const [row] = stores.data.quotaRows;
    assert.equal(row.quotaInfo[1].displayPct, 44.124);
    assert.equal(row.displayAvgQuota, 44.123);
    assert.equal(row.avgQuota, 44);
    assert.equal(stores.data.getUnfilteredQuotaData()[0].quotaInfo[0].pct, 0.441231 * 100);

    const template = fs.readFileSync(path.join(__dirname, '../public/views/models.html'), 'utf8');
    const styleBindings = template.match(/:style="getQuotaBarStyle\((?:row\.displayAvgQuota \?\? 0|q\.displayPct)\)"/g) || [];
    assert.equal(styleBindings.length, 4);
    assert.doesNotMatch(template, /quota-tier-(?:safe|mod|warn|danger)/);

    console.log('✓ Models quota bars render threshold gradients through inline styles');
}

runTests();
