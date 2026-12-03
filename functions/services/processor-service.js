/**
 * MiSub Core Processing Service
 * Handles the logic of: Profile Resolving -> Node Fetching -> Transformation Pipeline -> Response Rendering
 */

import { generateCombinedNodeList } from './subscription-service.js';
import { transformBuiltinSubscription } from '../modules/subscription/transformer-factory.js';
import {
    renderClashFromIniTemplate,
    renderSingboxFromIniTemplate,
    renderSurgeFromIniTemplate,
    renderLoonFromIniTemplate,
    renderQuanxFromIniTemplate,
    renderEgernFromIniTemplate,
} from '../modules/subscription/template-pipeline.js';
import { getBuiltinTemplate } from '../modules/subscription/builtin-template-registry.js';
import { fetchTransformTemplate } from '../modules/subscription/transform-template-cache.js';
import { resolveRuleTemplateSource } from '../modules/rule-template-handler.js';
import { base64EncodeUtf8 } from '../modules/utils.js';
import yaml from 'js-yaml';
import { urlsToClashProxies } from '../utils/url-to-clash.js';
import { resolveSafeDnsConfig } from '../modules/subscription/safe-dns.js';
import { applyMihomoChainProxyToClashConfig } from '../modules/subscription/mihomo-chain-proxy.js';

function getTemplateExtension(templateUrl) {
    const raw = typeof templateUrl === 'string' ? templateUrl.trim() : '';
    if (!raw) return '';

    try {
        const parsed = new URL(raw);
        return parsed.pathname.split('/').pop()?.split('.').pop()?.toLowerCase() || '';
    } catch {
        const cleanPath = raw.split('#')[0].split('?')[0];
        return cleanPath.split('/').pop()?.split('.').pop()?.toLowerCase() || '';
    }
}

export function isIniTemplateSource(templateSource, builtinTemplateEntry = null) {
    if (builtinTemplateEntry?.format === 'ini') return true;
    if (templateSource?.kind === 'custom') return true;
    return getTemplateExtension(templateSource?.value) === 'ini';
}

function stripInternalProxyFields(proxy) {
    if (!proxy || typeof proxy !== 'object') return proxy;
    const { metadata, ...publicProxy } = proxy;
    return publicProxy;
}

function deduplicateProxyNames(proxies) {
    const seen = new Map();
    proxies.forEach((proxy) => {
        if (!proxy?.name) return;
        const originalName = proxy.name;
        const count = seen.get(originalName) || 0;
        seen.set(originalName, count + 1);
        if (count > 0) {
            proxy.name = `${originalName} ${count + 1}`;
        }
    });
}

function buildClashProxies(nodeList, options) {
    const nodeUrls = String(nodeList || '')
        .split(/\r?\n+/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'));
    const proxies = urlsToClashProxies(nodeUrls, options).map(stripInternalProxyFields);
    deduplicateProxyNames(proxies);
    return proxies;
}

export function renderClashProviderPayload(nodeList, options) {
    const proxies = buildClashProxies(nodeList, options);
    return proxies.length ? yaml.dump({ proxies }, { lineWidth: -1, noRefs: true }) : '';
}

const HTTP_PROVIDERS_SETTING = 'x-misub-http-providers';
const LEGACY_PROVIDER_PLACEHOLDER = 'template-placeholder';

function parseClashYamlProfileTemplate(templateText) {
    if (typeof templateText !== 'string' || templateText.trim() === '') return null;

    try {
        const parsed = yaml.load(templateText);
        return Array.isArray(parsed?.['proxy-groups']) && Array.isArray(parsed.rules)
            ? parsed
            : null;
    } catch {
        return null;
    }
}

export function isClashYamlProfileTemplate(templateText) {
    return Boolean(parseClashYamlProfileTemplate(templateText));
}

function hasLegacyProviderPlaceholder(config) {
    const provider = config['proxy-providers']?.[LEGACY_PROVIDER_PLACEHOLDER];
    return (
        provider?.type === 'inline' &&
        provider.payload?.length === 1 &&
        provider.payload[0]?.type === 'direct' &&
        provider.payload[0]?.name === 'template-placeholder-direct'
    );
}

export function canRenderHttpProvidersFromTemplate(templateText) {
    const config = parseClashYamlProfileTemplate(templateText);
    if (!config || config['x-misub-chain-proxy'] || config.proxies?.length) return false;

    const groups = new Set(config['proxy-groups'].map((group) => group?.name));
    const builtin = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE']);
    const hasPlaceholder = hasLegacyProviderPlaceholder(config);
    return (
        config['proxy-groups'].some(
            (group) =>
                group?.['include-all-proxies'] ||
                group?.['include-all-providers'] ||
                group?.['include-all'] ||
                (hasPlaceholder && group?.use?.includes(LEGACY_PROVIDER_PLACEHOLDER))
        ) &&
        config['proxy-groups'].every((group) =>
            (group?.proxies || []).every((name) => groups.has(name) || builtin.has(name))
        )
    );
}

function moveInlineNodesToProviders(config, providerNames) {
    if (!Array.isArray(config.proxies)) return;

    // Chain-template nodes are generated from the template and have no provider URL.
    const providerNodes = new Set(
        config.proxies.filter((proxy) => !proxy['dialer-proxy']).map((proxy) => proxy.name)
    );
    config.proxies = config.proxies.filter((proxy) => !providerNodes.has(proxy.name));
    for (const group of config['proxy-groups']) {
        if (!Array.isArray(group?.proxies)) continue;

        const members = new Set(group.proxies.filter((name) => providerNodes.has(name)));
        if (members.size === 0) continue;

        group.proxies = group.proxies.filter((name) => !members.has(name));
        group.use = [...new Set([...(group.use || []), ...providerNames])];
        if (members.size < providerNodes.size && !group.filter) {
            // Preserve exact membership for groups generated from a subset of inline nodes.
            const escaped = [...members].map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
            group.filter = `^(?:${escaped.join('|')})$`;
        }
    }
}

export function renderClashHttpProviderProfile(templateText, sources, { moveNodes = false } = {}) {
    const config = parseClashYamlProfileTemplate(templateText);
    if (!config) return '';
    delete config[HTTP_PROVIDERS_SETTING];
    const defaults = config['proxy-providers-general'];
    const existing = config['proxy-providers'] || {};
    const hasPlaceholder = hasLegacyProviderPlaceholder(config);
    if (hasPlaceholder) delete existing[LEGACY_PROVIDER_PLACEHOLDER];
    const providers = new Map();
    for (const source of sources) {
        const name = source.name;
        if (!name || Object.hasOwn(existing, name) || providers.has(name)) return '';
        providers.set(name, {
            interval: 259200,
            ...defaults,
            type: 'http',
            url: source.url,
        });
    }

    if (moveNodes) moveInlineNodesToProviders(config, [...providers.keys()]);

    for (const group of config['proxy-groups']) {
        if (hasPlaceholder && Array.isArray(group?.use)) {
            group.use = [
                ...new Set(
                    group.use.flatMap((name) =>
                        name === LEGACY_PROVIDER_PLACEHOLDER ? [...providers.keys()] : [name]
                    )
                ),
            ];
        }
        if (group?.['include-all-proxies'] === true) {
            delete group['include-all-proxies'];
            group.use = [...new Set([...(group.use || []), ...providers.keys()])];
        }
    }

    config['proxy-providers'] = { ...existing, ...Object.fromEntries(providers) };
    return yaml.dump(config, { lineWidth: -1, noRefs: true });
}

/**
 * Extract the MiSub-only YAML chain declaration and normalize it to the unified model.
 *
 * Example:
 * x-misub-chain-proxy:
 *   entry-group: 🔗 链式前置
 *   landing-group: 🔗 链式落地
 *   clone-prefix: "🔗 链式落地|"
 */
function normalizeYamlChainConfigs(config) {
    const rawDeclaration = config['x-misub-chain-proxy'];
    delete config['x-misub-chain-proxy'];

    let declarations = [];
    if (Array.isArray(rawDeclaration)) {
        declarations = rawDeclaration;
    } else if (rawDeclaration && typeof rawDeclaration === 'object') {
        declarations = [rawDeclaration];
    }

    return declarations
        .filter(
            (declaration) =>
                declaration && typeof declaration === 'object' && !Array.isArray(declaration)
        )
        .map((declaration) => ({
            ...declaration,
            // Long names are the documented YAML form; short names mirror the unified model.
            group: declaration.group ?? declaration['landing-group'],
            entry: declaration.entry ?? declaration['entry-group'],
            prefix: declaration.prefix ?? declaration['clone-prefix'],
        }));
}

export function renderClashYamlProfileTemplate(templateText, nodeList, options = {}) {
    const config = yaml.load(templateText);
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
        return '';
    }
    delete config[HTTP_PROVIDERS_SETTING];

    const chainConfigs = normalizeYamlChainConfigs(config);
    config.proxies = buildClashProxies(nodeList, options);
    if (chainConfigs.length > 0) {
        applyMihomoChainProxyToClashConfig(config, {
            chainConfigs,
            enableDialerProxy: Boolean(options.isMeta),
        });
    }

    return yaml.dump(
        {
            ...config,
            dns: resolveSafeDnsConfig(config.dns, {
                mode: options.dnsMode,
                proxyGroup: '🌐 DNS 出口',
            }),
            proxies: config.proxies,
        },
        {
            indent: 2,
            lineWidth: -1,
            noRefs: true,
            quotingType: '"',
            forceQuotes: false,
        }
    );
}

export class ProcessorService {
    /**
     * Generate nodes based on target format and configuration
     * @param {Object} context
     * @param {Object} config
     * @param {Object} params
     */
    static async processNodes(context, config, params) {
        const {
            userAgent,
            targetMisubs,
            prependedContent,
            generationSettings,
            isDebugToken,
            shouldSkipCertVerify,
        } = params;

        // 1. Fetch and combine nodes
        const combinedNodeList = await generateCombinedNodeList(
            context,
            { ...config, enableAccessLog: false },
            userAgent,
            targetMisubs,
            prependedContent,
            generationSettings,
            isDebugToken,
            shouldSkipCertVerify
        );

        return combinedNodeList;
    }

    /**
     * Render the combined node list into the final format
     * @param {Object} options
     */
    static async renderOutput(options) {
        const {
            targetFormat,
            combinedNodeList,
            subName,
            config,
            builtinOptions = {},
            templateSource = { kind: 'none', value: '' },
            preloadedTemplateText,
            managedConfigUrl,
            storageAdapter,
            userInfoHeader,
        } = options || {};

        // Check for Base64 (simplest case)
        if (targetFormat === 'base64') {
            return {
                content: base64EncodeUtf8(combinedNodeList),
                contentType: 'text/plain; charset=utf-8',
                headers: userInfoHeader ? { 'Subscription-Userinfo': userInfoHeader } : {},
            };
        }

        // Handle built-in generation with optional templates
        const builtinProxyContent = transformBuiltinSubscription(combinedNodeList, targetFormat, {
            ...builtinOptions,
            managedConfigUrl,
        });

        if (!builtinProxyContent) {
            // Fallback to raw Base64 if generator fails
            return {
                content: base64EncodeUtf8(combinedNodeList),
                contentType: 'text/plain; charset=utf-8',
                headers: userInfoHeader ? { 'Subscription-Userinfo': userInfoHeader } : {},
            };
        }

        let finalContent = builtinProxyContent;
        let contentType = 'text/plain; charset=utf-8';
        const headers = userInfoHeader ? { 'Subscription-Userinfo': userInfoHeader } : {};

        const shouldApplyTemplate = !builtinOptions.hiddifyCompatible;
        const builtinTemplateEntry =
            shouldApplyTemplate && templateSource.kind === 'builtin'
                ? getBuiltinTemplate(templateSource.value)
                : null;
        const customTemplateEntry =
            shouldApplyTemplate && templateSource.kind === 'custom'
                ? await resolveRuleTemplateSource(storageAdapter, templateSource)
                : null;
        const remoteTemplateUrl =
            shouldApplyTemplate && templateSource.kind === 'remote' ? templateSource.value : '';

        if (builtinTemplateEntry || customTemplateEntry || remoteTemplateUrl) {
            const templateText =
                builtinTemplateEntry?.content ||
                customTemplateEntry?.content ||
                (preloadedTemplateText ??
                    (await fetchTransformTemplate(storageAdapter, remoteTemplateUrl)));
            const isIniTemplate = isIniTemplateSource(
                templateSource,
                builtinTemplateEntry || customTemplateEntry
            );

            if (templateText && isIniTemplate) {
                const renderParams = {
                    nodeList: combinedNodeList,
                    fileName: subName,
                    targetFormat,
                    ruleLevel: builtinOptions.ruleLevel,
                    interval: config.UpdateInterval || 86400,
                    managedConfigUrl,
                    skipCertVerify: builtinOptions.skipCertVerify,
                    enableUdp: builtinOptions.enableUdp,
                    isMeta: builtinOptions.isMeta,
                    customDnsOverride: builtinOptions.customDnsOverride || '',
                    dnsMode: builtinOptions.dnsMode || 'clean',
                    isChinaClient: builtinOptions.isChinaClient,
                };

                switch (targetFormat) {
                    case 'clash':
                        finalContent = renderClashFromIniTemplate(templateText, renderParams);
                        contentType = 'application/x-yaml; charset=utf-8';
                        break;
                    case 'singbox':
                    case 'sing-box':
                        finalContent = renderSingboxFromIniTemplate(templateText, renderParams);
                        contentType = 'application/json; charset=utf-8';
                        break;
                    case 'surge':
                    case 'surge&ver=4':
                        finalContent = renderSurgeFromIniTemplate(templateText, renderParams);
                        break;
                    case 'loon':
                        finalContent = renderLoonFromIniTemplate(templateText, renderParams);
                        break;
                    case 'quanx':
                        finalContent = renderQuanxFromIniTemplate(templateText, renderParams);
                        break;
                    case 'egern':
                        finalContent = renderEgernFromIniTemplate(templateText, renderParams);
                        contentType = 'application/x-yaml; charset=utf-8';
                        break;
                }
            } else if (
                templateText &&
                targetFormat === 'clash' &&
                isClashYamlProfileTemplate(templateText)
            ) {
                finalContent = renderClashYamlProfileTemplate(
                    templateText,
                    combinedNodeList,
                    builtinOptions
                );
                contentType = 'application/x-yaml; charset=utf-8';
                headers['X-MiSub-Template-Mode'] = 'clash-yaml-profile';
            }
        }

        // Set proper content type for built-in formats if not set by template
        if (contentType === 'text/plain; charset=utf-8') {
            if (targetFormat === 'clash' || targetFormat === 'egern')
                contentType = 'application/x-yaml; charset=utf-8';
            else if (targetFormat === 'singbox' || targetFormat === 'sing-box')
                contentType = 'application/json; charset=utf-8';
        }

        return {
            content: finalContent,
            contentType,
            headers,
        };
    }
}
