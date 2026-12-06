/**
 * @license
 * Copyright 2026 gemini-api2cli contributors
 * SPDX-License-Identifier: LicenseRef-CNC-1.0
 */

import { describe, it, expect } from 'vitest';
import {
  estimateVertexCost,
  resolveVertexPricingModel,
  VERTEX_TEXT_MODELS_PRICING,
} from './vertexPricing.js';
import type { UsageInfo } from './adapters/types.js';

describe('Vertex AI Pricing & Cost Estimation', () => {
  describe('resolveVertexPricingModel', () => {
    it('resolves model aliases correctly', () => {
      expect(resolveVertexPricingModel('auto')).toBe('gemini-3.8-flash');
      expect(resolveVertexPricingModel('auto-gemini-3')).toBe(
        'gemini-3-pro-preview',
      );
      expect(resolveVertexPricingModel('gemini-3.1-pro')).toBe(
        'gemini-3.1-pro-preview',
      );
      expect(
        resolveVertexPricingModel('gemini-3.1-pro-preview-customtools'),
      ).toBe('gemini-3.1-pro-preview');
      expect(resolveVertexPricingModel('carbon')).toBe('gemini-4-carbon');
      expect(resolveVertexPricingModel('gemini-4-carbon-cyber')).toBe(
        'gemini-4-carbon-cyber-permissive',
      );
      expect(resolveVertexPricingModel('argon')).toBe('gemini-4-argon');
      expect(resolveVertexPricingModel('gemini-4')).toBe('gemini-4-argon');
      expect(resolveVertexPricingModel('gemini-4-argon-cyber')).toBe(
        'gemini-4-argon-cyber-permissive',
      );
      expect(resolveVertexPricingModel('neon')).toBe('gemini-4-neon');
      expect(resolveVertexPricingModel('gemini-4-neon-cyber')).toBe(
        'gemini-4-neon-cyber-permissive',
      );
      expect(resolveVertexPricingModel('hydrogen')).toBe('gemini-4-hydrogen');
      expect(resolveVertexPricingModel('gemini-4-hydrogen-cyber')).toBe(
        'gemini-4-hydrogen-cyber-permissive',
      );
    });

    it('strips "models/" prefix and trims whitespace', () => {
      expect(
        resolveVertexPricingModel('  models/gemini-3.1-pro-preview  '),
      ).toBe('gemini-3.1-pro-preview');
      expect(resolveVertexPricingModel('models/gemini-3.5-flash')).toBe(
        'gemini-3.5-flash',
      );
      expect(resolveVertexPricingModel('models/gemini-4-carbon')).toBe(
        'gemini-4-carbon',
      );
      expect(resolveVertexPricingModel('models/gemini-4-argon')).toBe(
        'gemini-4-argon',
      );
      expect(resolveVertexPricingModel('models/gemini-4-neon')).toBe(
        'gemini-4-neon',
      );
      expect(resolveVertexPricingModel('models/gemini-4-hydrogen')).toBe(
        'gemini-4-hydrogen',
      );
    });

    it('matches versioned model names', () => {
      expect(resolveVertexPricingModel('gemini-3.8-flash-001')).toBe(
        'gemini-3.8-flash',
      );
      expect(resolveVertexPricingModel('gemini-1.5-pro-preview-0409')).toBe(
        'gemini-1.5-pro',
      );
      expect(resolveVertexPricingModel('gemini-3.5-flash-preview-02-05')).toBe(
        'gemini-3.5-flash',
      );
    });

    it('falls back to gemini-3.8-flash for unknown models', () => {
      expect(resolveVertexPricingModel('unknown-model-xyz')).toBe(
        'gemini-3.8-flash',
      );
    });
  });

  describe('estimateVertexCost - Output and Thinking tokens calculation', () => {
    it('calculates output cost summing BOTH output tokens and thinking tokens', () => {
      const usage: UsageInfo = {
        inputTokens: 0,
        outputTokens: 500,
        thoughtTokens: 1500,
        totalTokens: 2000,
      };

      const result = estimateVertexCost(
        'gemini-3.1-pro-preview',
        usage,
        'standard',
      );

      expect(result.outputTokens).toBe(500);
      expect(result.thoughtTokens).toBe(1500);
      expect(result.billableOutputTokens).toBe(2000);

      // gemini-3.1-pro-preview standard output rate is $12.00 / 1M
      // 2000 / 1,000,000 * 12 = $0.024
      expect(result.outputCostUsd).toBeCloseTo(0.024, 6);
      expect(result.inputCostUsd).toBe(0);
      expect(result.cachedCostUsd).toBe(0);
      expect(result.totalCostUsd).toBeCloseTo(0.024, 6);
    });

    it('handles requests with only output tokens (no thinking)', () => {
      const usage: UsageInfo = {
        inputTokens: 0,
        outputTokens: 1000,
        totalTokens: 1000,
      };

      const result = estimateVertexCost('gemini-3.5-flash', usage, 'standard');

      expect(result.outputTokens).toBe(1000);
      expect(result.thoughtTokens).toBe(0);
      expect(result.billableOutputTokens).toBe(1000);

      // gemini-3.5-flash standard output rate is $9.00 / 1M
      // 1000 / 1,000,000 * 9.0 = $0.009
      expect(result.outputCostUsd).toBeCloseTo(0.009, 6);
    });
  });

  describe('estimateVertexCost - Cached vs Uncached Input tokens', () => {
    it('separates cached tokens from input tokens and applies cached rate', () => {
      const usage: UsageInfo = {
        inputTokens: 10_000,
        cachedReadTokens: 8_000,
        outputTokens: 0,
        totalTokens: 10_000,
      };

      const result = estimateVertexCost(
        'gemini-3.1-pro-preview',
        usage,
        'standard',
      );

      expect(result.uncachedInputTokens).toBe(2000);
      expect(result.cachedTokens).toBe(8000);

      // gemini-3.1-pro-preview input is $2.00 / 1M, cached is $0.20 / 1M
      // uncached cost: 2000 / 1M * 2.00 = 0.004
      // cached cost: 8000 / 1M * 0.20 = 0.0016
      expect(result.inputCostUsd).toBeCloseTo(0.004, 6);
      expect(result.cachedCostUsd).toBeCloseTo(0.0016, 6);
      expect(result.totalCostUsd).toBeCloseTo(0.0056, 6);
    });

    it('accurately breaks down hit, miss, and out costs for gemini-3.1-pro-preview', () => {
      // 81,055 cached tokens (hit), 4,967 uncached input tokens (miss), 4,929 billable output tokens (out)
      const usage: UsageInfo = {
        inputTokens: 86_022,
        cachedReadTokens: 81_055,
        outputTokens: 2_000,
        thoughtTokens: 2_929,
        totalTokens: 90_951,
      };

      const result = estimateVertexCost(
        'gemini-3.1-pro-preview',
        usage,
        'standard',
      );

      // gemini-3.1-pro-preview standard rates:
      // cachedInputPricePer1M = 0.2 -> 81,055 / 1M * 0.2 = $0.016211 -> toFixed(4) = '0.0162'
      // inputPricePer1M = 2.0 -> 4,967 / 1M * 2.0 = $0.009934 -> toFixed(4) = '0.0099'
      // outputPricePer1M = 12.0 -> 4,929 / 1M * 12.0 = $0.059148 -> toFixed(4) = '0.0591'
      // total = 0.016211 + 0.009934 + 0.059148 = $0.085293 -> toFixed(4) = '0.0853'
      expect(result.cachedCostUsd.toFixed(4)).toBe('0.0162');
      expect(result.inputCostUsd.toFixed(4)).toBe('0.0099');
      expect(result.outputCostUsd.toFixed(4)).toBe('0.0591');
      expect(result.totalCostUsd.toFixed(4)).toBe('0.0853');
    });
  });

  describe('estimateVertexCost - Service Tiers (Standard, Flex, Priority)', () => {
    const usage: UsageInfo = {
      inputTokens: 100_000,
      outputTokens: 100_000,
      thoughtTokens: 100_000,
      totalTokens: 300_000,
    };

    it('calculates cost accurately with Standard tier', () => {
      const result = estimateVertexCost(
        'gemini-3.1-pro-preview',
        usage,
        'standard',
      );
      // input 100k * $2.00 = $0.20
      // output (100k + 100k) = 200k * $12.00 = $2.40
      // total = $2.60
      expect(result.inputCostUsd).toBeCloseTo(0.2, 4);
      expect(result.outputCostUsd).toBeCloseTo(2.4, 4);
      expect(result.totalCostUsd).toBeCloseTo(2.6, 4);
    });

    it('calculates cost accurately with Flex tier (discounted)', () => {
      const result = estimateVertexCost(
        'gemini-3.1-pro-preview',
        usage,
        'flex',
      );
      // input 100k * $1.00 = $0.10
      // output 200k * $6.00 = $1.20
      // total = $1.30
      expect(result.inputCostUsd).toBeCloseTo(0.1, 4);
      expect(result.outputCostUsd).toBeCloseTo(1.2, 4);
      expect(result.totalCostUsd).toBeCloseTo(1.3, 4);
    });

    it('calculates cost accurately with Priority tier (surged)', () => {
      const result = estimateVertexCost(
        'gemini-3.1-pro-preview',
        usage,
        'priority',
      );
      // input 100k * $3.60 = $0.36
      // output 200k * $21.60 = $4.32
      // total = $4.68
      expect(result.inputCostUsd).toBeCloseTo(0.36, 4);
      expect(result.outputCostUsd).toBeCloseTo(4.32, 4);
      expect(result.totalCostUsd).toBeCloseTo(4.68, 4);
    });
  });

  describe('estimateVertexCost - Context Threshold Tier (>200K)', () => {
    it('applies extended pricing when input tokens exceed context threshold', () => {
      const usageUnder: UsageInfo = {
        inputTokens: 150_000,
        outputTokens: 10_000,
        totalTokens: 160_000,
      };
      const usageOver: UsageInfo = {
        inputTokens: 250_000,
        outputTokens: 10_000,
        totalTokens: 260_000,
      };

      const under = estimateVertexCost(
        'gemini-3.1-pro-preview',
        usageUnder,
        'standard',
      );
      const over = estimateVertexCost(
        'gemini-3.1-pro-preview',
        usageOver,
        'standard',
      );

      // Under <= 200k: input $2.00/1M, output $12/1M
      // 150k * 2.00/1M = 0.30, 10k * 12/1M = 0.12 -> 0.42
      expect(under.totalCostUsd).toBeCloseTo(0.42, 4);

      // Over > 200k: input $4.00/1M, output $18/1M
      // 250k * 4.00/1M = 1.00, 10k * 18/1M = 0.18 -> 1.18
      expect(over.totalCostUsd).toBeCloseTo(1.18, 4);
    });
  });

  describe('estimateVertexCost - Gemini 4 Argon', () => {
    it('calculates cost for gemini-4-argon standard pricing with thinking tokens', () => {
      // 10,000 cached tokens, 40,000 uncached input tokens, 2,000 output + 3,000 thought tokens
      const usage: UsageInfo = {
        inputTokens: 50_000,
        cachedReadTokens: 10_000,
        outputTokens: 2_000,
        thoughtTokens: 3_000,
        totalTokens: 55_000,
      };

      const result = estimateVertexCost('gemini-4-argon', usage, 'standard');

      // Standard rate:
      // cached: 10,000 / 1M * 0.20 = $0.002
      // uncached input: 40,000 / 1M * 4.0 = $0.160
      // billable output: (2000 + 3000) / 1M * 20.0 = $0.100
      // total: 0.002 + 0.160 + 0.100 = $0.262
      expect(result.cachedCostUsd).toBeCloseTo(0.002, 6);
      expect(result.inputCostUsd).toBeCloseTo(0.16, 6);
      expect(result.outputCostUsd).toBeCloseTo(0.1, 6);
      expect(result.totalCostUsd).toBeCloseTo(0.262, 6);
    });

    it('calculates cost for gemini-4-argon under Flex tier (0.5x)', () => {
      const usage: UsageInfo = {
        inputTokens: 100_000,
        outputTokens: 100_000,
        thoughtTokens: 0,
        totalTokens: 200_000,
      };

      const result = estimateVertexCost('gemini-4-argon', usage, 'flex');
      // flex: input $2.00, output $10.00
      // inputCost: 100,000 / 1M * 2.00 = 0.20
      // outputCost: 100,000 / 1M * 10.00 = 1.00
      // total: 1.20
      expect(result.inputCostUsd).toBeCloseTo(0.2, 6);
      expect(result.outputCostUsd).toBeCloseTo(1.0, 6);
      expect(result.totalCostUsd).toBeCloseTo(1.2, 6);
    });

    it('calculates cost for gemini-4-argon under Priority tier (1.8x)', () => {
      const usage: UsageInfo = {
        inputTokens: 100_000,
        outputTokens: 100_000,
        thoughtTokens: 0,
        totalTokens: 200_000,
      };

      const result = estimateVertexCost('gemini-4-argon', usage, 'priority');
      // priority: input $7.20, output $36.00
      // inputCost: 100,000 / 1M * 7.20 = 0.72
      // outputCost: 100,000 / 1M * 36.00 = 3.60
      // total: 4.32
      expect(result.inputCostUsd).toBeCloseTo(0.72, 6);
      expect(result.outputCostUsd).toBeCloseTo(3.6, 6);
      expect(result.totalCostUsd).toBeCloseTo(4.32, 6);
    });

    it('calculates cost for gemini-4-argon-cyber-permissive', () => {
      const usage: UsageInfo = {
        inputTokens: 100_000,
        cachedReadTokens: 10_000,
        outputTokens: 100_000,
        thoughtTokens: 0,
        totalTokens: 200_000,
      };

      const result = estimateVertexCost(
        'gemini-4-argon-cyber-permissive',
        usage,
        'standard',
      );
      expect(result.inputCostUsd).toBeCloseTo(0.36, 6);
      expect(result.cachedCostUsd).toBeCloseTo(0.002, 6);
      expect(result.outputCostUsd).toBeCloseTo(2.0, 6);
      expect(result.totalCostUsd).toBeCloseTo(2.362, 6);
    });
  });

  describe('estimateVertexCost - Gemini 4 Carbon', () => {
    it('calculates cost for gemini-4-carbon standard pricing with thinking tokens', () => {
      const usage: UsageInfo = {
        inputTokens: 50_000,
        cachedReadTokens: 10_000,
        outputTokens: 2_000,
        thoughtTokens: 3_000,
        totalTokens: 55_000,
      };

      const result = estimateVertexCost('gemini-4-carbon', usage, 'standard');

      expect(result.cachedCostUsd).toBeCloseTo(0.002, 6);
      expect(result.inputCostUsd).toBeCloseTo(0.16, 6);
      expect(result.outputCostUsd).toBeCloseTo(0.1, 6);
      expect(result.totalCostUsd).toBeCloseTo(0.262, 6);
    });

    it('calculates cost for gemini-4-carbon under Flex tier (0.5x)', () => {
      const usage: UsageInfo = {
        inputTokens: 100_000,
        outputTokens: 100_000,
        thoughtTokens: 0,
        totalTokens: 200_000,
      };

      const result = estimateVertexCost('gemini-4-carbon', usage, 'flex');
      expect(result.inputCostUsd).toBeCloseTo(0.2, 6);
      expect(result.outputCostUsd).toBeCloseTo(1.0, 6);
      expect(result.totalCostUsd).toBeCloseTo(1.2, 6);
    });

    it('calculates cost for gemini-4-carbon under Priority tier (1.8x)', () => {
      const usage: UsageInfo = {
        inputTokens: 100_000,
        outputTokens: 100_000,
        thoughtTokens: 0,
        totalTokens: 200_000,
      };

      const result = estimateVertexCost('gemini-4-carbon', usage, 'priority');
      expect(result.inputCostUsd).toBeCloseTo(0.72, 6);
      expect(result.outputCostUsd).toBeCloseTo(3.6, 6);
      expect(result.totalCostUsd).toBeCloseTo(4.32, 6);
    });

    it('calculates cost for gemini-4-carbon-cyber-permissive', () => {
      const usage: UsageInfo = {
        inputTokens: 100_000,
        cachedReadTokens: 10_000,
        outputTokens: 100_000,
        thoughtTokens: 0,
        totalTokens: 200_000,
      };

      const result = estimateVertexCost(
        'gemini-4-carbon-cyber-permissive',
        usage,
        'standard',
      );
      expect(result.inputCostUsd).toBeCloseTo(0.36, 6);
      expect(result.cachedCostUsd).toBeCloseTo(0.002, 6);
      expect(result.outputCostUsd).toBeCloseTo(2.0, 6);
      expect(result.totalCostUsd).toBeCloseTo(2.362, 6);
    });
  });

  describe('estimateVertexCost - Gemini 4 Neon & Hydrogen', () => {
    it('calculates cost for gemini-4-neon across Standard, Flex, and Priority tiers', () => {
      const usage: UsageInfo = {
        inputTokens: 50_000,
        cachedReadTokens: 10_000,
        outputTokens: 2_000,
        thoughtTokens: 3_000,
        totalTokens: 55_000,
      };

      const std = estimateVertexCost('gemini-4-neon', usage, 'standard');
      expect(std.cachedCostUsd).toBeCloseTo(0.0015, 6);
      expect(std.inputCostUsd).toBeCloseTo(0.12, 6);
      expect(std.outputCostUsd).toBeCloseTo(0.075, 6);
      expect(std.totalCostUsd).toBeCloseTo(0.1965, 6);

      const flex = estimateVertexCost('gemini-4-neon', usage, 'flex');
      expect(flex.totalCostUsd).toBeCloseTo(0.09825, 6);

      const priority = estimateVertexCost('gemini-4-neon', usage, 'priority');
      expect(priority.totalCostUsd).toBeCloseTo(0.3537, 6);
    });

    it('calculates cost for gemini-4-hydrogen across Standard, Flex, and Priority tiers', () => {
      const usage: UsageInfo = {
        inputTokens: 50_000,
        cachedReadTokens: 10_000,
        outputTokens: 2_000,
        thoughtTokens: 3_000,
        totalTokens: 55_000,
      };

      const std = estimateVertexCost('gemini-4-hydrogen', usage, 'standard');
      expect(std.cachedCostUsd).toBeCloseTo(0.00075, 6);
      expect(std.inputCostUsd).toBeCloseTo(0.06, 6);
      expect(std.outputCostUsd).toBeCloseTo(0.0375, 6);
      expect(std.totalCostUsd).toBeCloseTo(0.09825, 6);

      const flex = estimateVertexCost('gemini-4-hydrogen', usage, 'flex');
      expect(flex.totalCostUsd).toBeCloseTo(0.049125, 6);

      const priority = estimateVertexCost(
        'gemini-4-hydrogen',
        usage,
        'priority',
      );
      expect(priority.totalCostUsd).toBeCloseTo(0.17685, 6);
    });
  });

  describe('Model Coverage', () => {
    it('contains pricing for all required text models', () => {
      const expectedModels = [
        'gemini-4-carbon',
        'gemini-4-carbon-cyber-permissive',
        'gemini-4-argon',
        'gemini-4-argon-cyber-permissive',
        'gemini-4-neon',
        'gemini-4-neon-cyber-permissive',
        'gemini-4-hydrogen',
        'gemini-4-hydrogen-cyber-permissive',
        'gemini-3.1-pro-preview',
        'gemini-3-pro-preview',
        'gemini-3.8-flash',
        'gemini-3.7-flash',
        'gemini-3.6-flash',
        'gemini-3.8-flash-cyber',
        'gemini-3.5-flash',
        'gemini-3-flash-preview',
        'gemini-3.5-flash-lite',
        'gemini-3.1-flash-lite',
        'gemini-1.5-pro',
        'gemini-1.5-flash',
        'gemini-1.0-pro',
        'gemma-4-26b',
        'gemma-4-31b',
      ];

      for (const model of expectedModels) {
        expect(VERTEX_TEXT_MODELS_PRICING[model]).toBeDefined();
        expect(
          VERTEX_TEXT_MODELS_PRICING[model].standard.base.inputPricePer1M,
        ).toBeGreaterThan(0);
        expect(
          VERTEX_TEXT_MODELS_PRICING[model].standard.base.outputPricePer1M,
        ).toBeGreaterThan(0);
      }
    });
  });
});
