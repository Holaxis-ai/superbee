export function manual() {
  return {
    title: "Orchard field manual",
    edition: "0.3",
    base: "/manual/",
    pages: [
      {
        id: "guide/start",
        title: "First harvest",
        body: 'Choose a dry morning. Read the [pear notes](../fruit/pear.md "Pears") before picking.',
      },
      {
        id: "fruit/pear",
        title: "Picking pears",
        body: "## A gentle lift\n\nTilt a pear upwards. A mature fruit will come away with its stem intact.",
      },
    ],
  };
}
export function town() {
  const restaurant = { id: "market", name: "Market café", summary: "A small kitchen by the canal." };
  const dishes = [
    { id: "d1", name: "Pear tart", available: true, margin: "PRIVATE-COST" },
    { id: "d2", name: "DRAFT", available: false },
  ];
  return {
    title: "Canal guide",
    edition: "0.3",
    base: "/guide/",
    pages: [
      {
        id: restaurant.id,
        title: restaurant.name,
        body:
          restaurant.summary +
          "\n\n## On the menu\n\n" +
          dishes
            .filter((d) => d.available)
            .map((d) => "- " + d.name)
            .join("\n"),
      },
    ],
  };
}
