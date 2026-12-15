import { getAddress, isAddress, type Address } from "viem";

import { deploy } from "../../actions/ntt-pauser/deploy";
import type { MigrationStep } from "./types";

const step: MigrationStep = {
  name: "001-deploy-pauser",
  description: "Deploy NttPauser and its proxy, initialized atomically, on Hydration",
  action: async (ctx) => {
    const required = (key: string) => {
      const value = ctx.env[key];
      if (!value) throw new Error(`Missing ${key}`);
      return value;
    };
    const address = (key: string, value: string): Address => {
      if (!isAddress(value)) throw new Error(`Invalid ${key}: ${value}`);
      return getAddress(value);
    };

    return deploy({
      ...ctx.wallet.hydration,
      owner: address("NTT_PAUSER_OWNER", required("NTT_PAUSER_OWNER")),
      members: required("NTT_PAUSER_MEMBERS")
        .split(",")
        .map((value) => address("NTT_PAUSER_MEMBERS", value.trim())),
    });
  },
};

export default step;
