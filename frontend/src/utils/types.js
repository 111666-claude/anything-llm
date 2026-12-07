export function castToType(key, value) {
  const definitions = {
    openAiTemp: {
      cast: (value) => (value === "" ? null : Number(value)),
    },
    openAiHistory: {
      cast: (value) => Number(value),
    },
    similarityThreshold: {
      cast: (value) => parseFloat(value),
    },
    topN: {
      cast: (value) => Number(value),
    },
    router_id: {
      cast: (value) => (value ? Number(value) : null),
    },
    evidenceGateEnabled: {
      cast: (value) =>
        value === true ||
        value === "true" ||
        value === "on" ||
        value === "1" ||
        value === "yes",
    },
    evidenceGateThreshold: {
      cast: (value) => parseFloat(value),
    },
  };

  if (!definitions.hasOwnProperty(key)) return value;
  return definitions[key].cast(value);
}
