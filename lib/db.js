'use strict';

const mongoose = require('mongoose');

/**
 * Single shared MongoDB connection.
 *
 * Polls, send history and the WhatsApp session all live in Mongo, so the
 * connection is opened once at startup and handed to each store rather than
 * each one dialling out on its own.
 */
async function connect(uri) {
    if (!uri) {
        throw new Error(
            'MONGODB_URI is required. Polls and history are stored in MongoDB - ' +
            'set it in .env (see .env.example).'
        );
    }

    try {
        await mongoose.connect(uri, {
            serverSelectionTimeoutMS: 15000
        });
    } catch (err) {
        throw new Error(
            `Could not connect to MongoDB: ${err.message}. ` +
            'Check MONGODB_URI, and that your Atlas Network Access allows this host.'
        );
    }

    // Without a database in the URI path the driver falls back to a default,
    // and collections quietly land somewhere unexpected.
    const name = mongoose.connection.name;
    if (!name || name === 'test') {
        console.warn(
            `WARNING: MONGODB_URI has no explicit database (using "${name || 'default'}"). ` +
            'Add one to the path, e.g. .../whatsapp-bot?retryWrites=true'
        );
    }

    console.log(`MongoDB connected (database "${name}").`);
    return mongoose;
}

async function disconnect() {
    try {
        await mongoose.disconnect();
    } catch (err) {
        console.error('Error while closing MongoDB:', err.message);
    }
}

const isConnected = () => mongoose.connection.readyState === 1;

module.exports = { connect, disconnect, isConnected, mongoose };
