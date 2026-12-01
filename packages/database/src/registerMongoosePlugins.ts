import mongoose from 'mongoose';
import mongooseLeanVirtuals from 'mongoose-lean-virtuals';

// Mongoose applies global plugins when a model compiles, so every model file imports this module
// (registerMongoosePlugins.test.ts enforces it); the package root alone runs too late for its models.
mongoose.plugin(mongooseLeanVirtuals);
