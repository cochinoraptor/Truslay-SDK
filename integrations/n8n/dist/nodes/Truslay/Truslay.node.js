"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.Truslay = void 0;
const n8n_workflow_1 = require("n8n-workflow");
const sdk_1 = require("@truslay/sdk");
/**
 * Detecta el fallo de transporte del firewall sin acoplarse a una versión
 * concreta del SDK: 2.2.0 exporta `TruslayFirewallUnreachable` con `code`,
 * y 2.1.0 devolvía el BLOCK sin lanzar. Se comprueba `code` y `name` para
 * funcionar con cualquiera de las dos.
 */
function isFirewallUnreachable(error) {
    if (!error || typeof error !== 'object')
        return false;
    const candidate = error;
    return (candidate.code === 'TRUSLAY_FIREWALL_UNREACHABLE' ||
        candidate.name === 'TruslayFirewallUnreachable');
}
/**
 * Truslay node: asks the firewall for a verdict before the workflow performs
 * the action represented by each incoming item.
 *
 * The SDK is consumed as an external dependency (`@truslay/sdk@2.2.0`); the
 * constructor signature is the v2.x one, with the operator type as the
 * SECOND POSITIONAL ARGUMENT. An `operatorType` key inside the config object is
 * silently ignored by the SDK, so the behavioural and scraping guards for
 * `agent` would never be applied.
 */
class Truslay {
    constructor() {
        this.description = {
            displayName: 'Truslay',
            name: 'truslay',
            icon: 'file:truslay-logo.png',
            group: ['transform'],
            version: 1,
            subtitle: '={{$parameter["intent"]}}',
            description: 'Evaluate an action against the Truslay firewall and stop, error or flag the item when the verdict is BLOCK',
            defaults: {
                name: 'Truslay',
            },
            inputs: ['main'],
            outputs: ['main'],
            credentials: [
                {
                    name: 'truslayApi',
                    required: true,
                },
            ],
            properties: [
                {
                    displayName: 'Resource',
                    name: 'resource',
                    type: 'options',
                    noDataExpression: true,
                    options: [
                        {
                            name: 'Evaluate Action',
                            value: 'evaluateAction',
                        },
                    ],
                    default: 'evaluateAction',
                },
                {
                    displayName: 'Operation',
                    name: 'operation',
                    type: 'options',
                    noDataExpression: true,
                    displayOptions: {
                        show: {
                            resource: ['evaluateAction'],
                        },
                    },
                    options: [
                        {
                            name: 'Check Security',
                            value: 'checkSecurity',
                            description: 'Ask the firewall whether this action may run',
                            action: 'Check the security of an action',
                        },
                    ],
                    default: 'checkSecurity',
                },
                {
                    displayName: 'Intent',
                    name: 'intent',
                    type: 'options',
                    noDataExpression: true,
                    displayOptions: {
                        show: {
                            resource: ['evaluateAction'],
                            operation: ['checkSecurity'],
                        },
                    },
                    options: [
                        {
                            name: 'Webhook Incoming',
                            value: 'webhook_incoming',
                            description: 'Inbound webhook or API event',
                        },
                        {
                            name: 'Scraping Request',
                            value: 'scraping_request',
                            description: 'Automated read of an external site',
                        },
                        {
                            name: 'Database Write',
                            value: 'database_write',
                            description: 'Insert, update or delete a record',
                        },
                        {
                            name: 'Checkout',
                            value: 'checkout',
                            description: 'Place an order or take a payment',
                        },
                        {
                            name: 'Agent Navigation',
                            value: 'agent_navigation',
                            description: 'An autonomous agent moving through a page or flow',
                        },
                    ],
                    default: 'webhook_incoming',
                    description: 'What the workflow is about to do, as seen by the firewall',
                },
                {
                    displayName: 'Shield',
                    name: 'shield',
                    type: 'options',
                    noDataExpression: true,
                    displayOptions: {
                        show: {
                            resource: ['evaluateAction'],
                            operation: ['checkSecurity'],
                        },
                    },
                    options: [
                        {
                            name: 'E-Commerce',
                            value: 'e-commerce',
                            description: 'Cart, pricing and checkout policies',
                        },
                        {
                            name: 'Finance',
                            value: 'finance',
                            description: 'Payments, transfers and ledger policies',
                        },
                        {
                            name: 'CRM',
                            value: 'crm',
                            description: 'Customer data and record policies',
                        },
                        {
                            name: 'Automation',
                            value: 'automation',
                            description: 'Internal jobs and workflow policies',
                        },
                        {
                            name: 'None',
                            value: 'none',
                            description: 'No shield: the firewall applies the account default',
                        },
                    ],
                    default: 'e-commerce',
                    description: 'Shield that evaluates this action (sent as x-shield-id)',
                },
                {
                    displayName: 'On Block Action',
                    name: 'onBlock',
                    type: 'options',
                    noDataExpression: true,
                    displayOptions: {
                        show: {
                            resource: ['evaluateAction'],
                            operation: ['checkSecurity'],
                        },
                    },
                    options: [
                        {
                            name: 'Stop Workflow',
                            value: 'stopWorkflow',
                            description: 'Fail the node: the workflow stops and nothing downstream runs',
                        },
                        {
                            name: 'Output Error Item',
                            value: 'outputErrorItem',
                            description: 'Emit the item with the BLOCK verdict and an `error` field so an IF node can route it',
                        },
                        {
                            name: 'Continue with Warning',
                            value: 'continueWithWarning',
                            description: 'Emit the item with the BLOCK verdict and a `truslay_warning` field, and keep the workflow running',
                        },
                    ],
                    default: 'stopWorkflow',
                    description: 'What to do when the firewall returns BLOCK or any verdict other than ALLOW',
                },
                {
                    displayName: 'Allow on Firewall Failure',
                    name: 'allowOnFailure',
                    type: 'boolean',
                    default: false,
                    displayOptions: {
                        show: {
                            resource: ['evaluateAction'],
                            operation: ['checkSecurity'],
                        },
                    },
                    description: 'Fail-OPEN: forward the item when the firewall cannot be reached instead of stopping the workflow. Off by default (fail-closed); enable it only if you accept acting without a verdict in Live mode.',
                },
            ],
        };
    }
    async execute() {
        const items = this.getInputData();
        const returnData = [];
        const credentials = await this.getCredentials('truslayApi');
        const environment = (credentials.environment ?? 'sandbox');
        const apiKey = (credentials.apiKey ?? '').trim();
        const firewallUrl = (credentials.firewallUrl ?? '').trim();
        if (environment === 'live' && (apiKey === '' || firewallUrl === '')) {
            throw new n8n_workflow_1.NodeOperationError(this.getNode(), 'Live mode requires both an API Key and a Firewall URL', {
                description: 'Open the Truslay API credentials and fill in both fields, or switch the environment back to Sandbox.',
            });
        }
        // v2.2.0 signature: config first, operatorType as the SECOND POSITIONAL ARGUMENT.
        // Sandbox has no policies loaded, so 2.2.0 blocks it with `sandbox_no_policies`;
        // the node's Sandbox credential is the explicit permissive test environment.
        const truslay = new sdk_1.TruslayUniversalClient({
            mode: 'collaboration',
            firewallMode: environment,
            ...(environment === 'sandbox' ? { allowByDefault: true } : {}),
            ...(apiKey !== '' ? { apiKey } : {}),
            ...(firewallUrl !== '' ? { firewallUrl } : {}),
        }, 'agent');
        for (let i = 0; i < items.length; i++) {
            try {
                const intent = this.getNodeParameter('intent', i);
                const shield = this.getNodeParameter('shield', i);
                const onBlock = this.getNodeParameter('onBlock', i);
                const shieldId = shield === 'none' ? undefined : shield;
                const verdict = await truslay.evaluateAction({
                    intent,
                    payload: items[i].json,
                }, shieldId === undefined ? undefined : { shieldId });
                const audited = {
                    ...items[i].json,
                    truslay_verdict: verdict.verdict,
                    truslay_reason: verdict.reason ?? (verdict.verdict === 'ALLOW' ? 'allowed' : 'blocked'),
                    truslay_environment: environment,
                    truslay_shield: shield,
                };
                if (verdict.latencyMs !== undefined) {
                    audited.truslay_latency_ms = verdict.latencyMs;
                }
                if (verdict.auditId !== undefined) {
                    audited.truslay_audit_id = verdict.auditId;
                }
                // Anything other than ALLOW is treated as blocked: the SDK has no
                // approval channel, so REVIEW must not let the action through.
                if (verdict.verdict === 'ALLOW') {
                    returnData.push({ json: audited, pairedItem: { item: i } });
                    continue;
                }
                const message = `Truslay blocked '${intent}'${verdict.reason ? ` (${verdict.reason})` : ''}`;
                if (onBlock === 'stopWorkflow') {
                    throw new n8n_workflow_1.NodeOperationError(this.getNode(), message, {
                        itemIndex: i,
                        description: 'On Block Action is set to Stop Workflow. Switch to Output Error Item or Continue with Warning to keep the run alive.',
                    });
                }
                if (onBlock === 'outputErrorItem') {
                    returnData.push({
                        json: { ...audited, error: message },
                        pairedItem: { item: i },
                    });
                    continue;
                }
                const warning = `${message} — item forwarded because On Block Action is Continue with Warning`;
                this.logger.warn(warning);
                returnData.push({
                    json: { ...audited, truslay_warning: warning },
                    pairedItem: { item: i },
                });
            }
            catch (error) {
                // Fail-closed es el comportamiento por defecto: sin veredicto no hay
                // acción. El checkbox existe solo para no romper workflows legacy.
                if (isFirewallUnreachable(error)) {
                    const allowOnFailure = this.getNodeParameter('allowOnFailure', i, false);
                    if (allowOnFailure) {
                        const warning = 'Truslay firewall unreachable — item forwarded because "Allow on Firewall Failure" is enabled';
                        this.logger.warn(warning);
                        returnData.push({
                            json: {
                                ...items[i].json,
                                truslay_verdict: 'FAIL_OPEN',
                                truslay_environment: environment,
                                truslay_warning: warning,
                            },
                            pairedItem: { item: i },
                        });
                        continue;
                    }
                    throw new n8n_workflow_1.NodeOperationError(this.getNode(), 'Truslay firewall unreachable: the workflow stopped (fail-closed)', {
                        itemIndex: i,
                        description: 'The action behind this item was NOT executed because the firewall could not return a verdict. Enable "Allow on Firewall Failure" only if you accept running without one.',
                    });
                }
                if (this.continueOnFail()) {
                    returnData.push({
                        json: {
                            ...items[i].json,
                            error: error instanceof Error ? error.message : String(error),
                        },
                        pairedItem: { item: i },
                    });
                    continue;
                }
                if (error instanceof n8n_workflow_1.NodeOperationError) {
                    throw error;
                }
                throw new n8n_workflow_1.NodeOperationError(this.getNode(), error, { itemIndex: i });
            }
        }
        return [returnData];
    }
}
exports.Truslay = Truslay;
//# sourceMappingURL=Truslay.node.js.map