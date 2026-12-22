export default {
  abilities: {
    strike: {
      description: "Resolve one blow.",
      input: { target: "txt" },
      run: () => ({ hit: true }),
    },
    dodge: { description: "Step aside.", run: () => ({ dodged: true }) },
  },
};
