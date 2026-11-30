'use strict';

/**
 * Regression tests for the Truslay n8n node.
 *
 * They run against `dist/` — the artifact n8n actually loads — after
 * `npm run build`, so a stale build fails these tests instead of reaching
 * users. The node is exercised with a fake IExecuteFunctions context; only the
 * methods the node calls are implemented.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { Truslay } = require('../dist/nodes/Truslay/Truslay.node.js');

const UNREACHABLE_FIREWALL = 'http://127.0.0.1:9';

function makeContext({ credentials, params = {}, items, continueOnFail = false }) {
	const warnings = [];
	const calls = { fetch: 0 };

	const ctx = {
		getInputData: () => items ?? [{ json: { intent: 'checkout', total: 120 } }],
		getCredentials: async () => credentials,
		getNodeParameter: (name, _itemIndex, fallback) => (name in params ? params[name] : fallback),
		getNode: () => ({ name: 'Truslay', type: 'n8n-nodes-truslay.truslay' }),
		continueOnFail: () => continueOnFail,
		logger: {
			warn: (message) => warnings.push(message),
			debug: () => {},
			info: () => {},
			error: () => {},
		},
		helpers: { httpRequest: async () => { calls.fetch += 1; } },
	};

	return { ctx, warnings, calls };
}

const stopWorkflowParams = { intent: 'checkout', shield: 'e-commerce', onBlock: 'stopWorkflow' };

test('sandbox returns ALLOW / sandbox_mode so test workflows keep running', async () => {
	const { ctx } = makeContext({
		credentials: { environment: 'sandbox', apiKey: '', firewallUrl: '' },
		params: stopWorkflowParams,
	});

	const [items] = await new Truslay().execute.call(ctx);

	assert.equal(items.length, 1);
	assert.equal(items[0].json.truslay_verdict, 'ALLOW');
	assert.equal(items[0].json.truslay_reason, 'sandbox_mode');
	assert.equal(items[0].json.truslay_environment, 'sandbox');
	assert.equal(items[0].json.total, 120, 'the incoming payload must be preserved');
});

test('live with an unreachable firewall stops the workflow (fail-closed)', async () => {
	const { ctx } = makeContext({
		credentials: { environment: 'live', apiKey: 'trs_test_key', firewallUrl: UNREACHABLE_FIREWALL },
		params: stopWorkflowParams,
	});

	await assert.rejects(
		() => new Truslay().execute.call(ctx),
		(error) => {
			assert.match(error.message, /firewall unreachable/i);
			assert.match(error.message, /fail-closed/i);
			return true;
		},
	);
});

test('"Allow on Firewall Failure" forwards the item as FAIL_OPEN', async () => {
	const { ctx, warnings } = makeContext({
		credentials: { environment: 'live', apiKey: 'trs_test_key', firewallUrl: UNREACHABLE_FIREWALL },
		params: { ...stopWorkflowParams, allowOnFailure: true },
	});

	const [items] = await new Truslay().execute.call(ctx);

	assert.equal(items.length, 1);
	assert.equal(items[0].json.truslay_verdict, 'FAIL_OPEN');
	assert.equal(items[0].json.truslay_environment, 'live');
	assert.equal(items[0].json.total, 120, 'the incoming payload must be preserved');
	assert.match(String(items[0].json.truslay_warning), /unreachable/i);
	assert.equal(warnings.length, 1, 'the fail-open decision must be logged');
});
