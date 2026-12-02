/*
 * Leave-one-pose-out check for the shipped starter models.
 * Run from the project root: node tools/validate_model.js
 */
"use strict";

const Classifiers = require("../classifiers.js");
const Trainer = require("./train_model.js");

const rawSamples = Trainer.readStarterSamples();
let correctKnn = 0;
let correctMlp = 0;

for (let heldOut = 0; heldOut < rawSamples.length; heldOut += 1) {
  const training = rawSamples.filter((_, index) => index !== heldOut);
  const featureSamples = Trainer.buildFeatureSamples(training, 14, 20261125);
  const knnModel = Trainer.writeKnn(featureSamples, null);
  const knn = Classifiers.createKnn(knnModel);
  const { model: mlpModel } = Trainer.trainMlp(featureSamples, 1200, 20261125, null);
  const mlp = Classifiers.createMlp(mlpModel);

  const features = Classifiers.extractFeatures(rawSamples[heldOut].points);
  const expected = rawSamples[heldOut].label === "down" ? 1 : 0;
  const knnDown = knn.predict(features).pDown >= 0.5 ? 1 : 0;
  const mlpDown = mlp.predict(features).pDown >= 0.5 ? 1 : 0;

  if (knnDown === expected) correctKnn += 1;
  if (mlpDown === expected) correctMlp += 1;
}

console.log(`Leave-one-pose-out (${rawSamples.length} poses):`);
console.log(`  kNN ${correctKnn}/${rawSamples.length}`);
console.log(`  MLP ${correctMlp}/${rawSamples.length}`);
