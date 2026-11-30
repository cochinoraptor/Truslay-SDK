import { type IExecuteFunctions, type INodeExecutionData, type INodeType, type INodeTypeDescription } from 'n8n-workflow';
/**
 * Truslay node: asks the firewall for a verdict before the workflow performs
 * the action represented by each incoming item.
 *
 * The SDK is consumed as an external dependency (`@truslay/sdk@2.1.0`); the
 * constructor signature is the v2.1.0 one, with the operator type as the
 * SECOND POSITIONAL ARGUMENT. An `operatorType` key inside the config object is
 * silently ignored by the SDK, so the behavioural and scraping guards for
 * `agent` would never be applied.
 */
export declare class Truslay implements INodeType {
    description: INodeTypeDescription;
    execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]>;
}
