import { jest, describe, beforeEach, afterEach, it, expect } from '@jest/globals';
import { AddressInfo } from 'net';
import { WebSocketServer } from 'ws';
import { HassWebSocketClient } from '../../src/hass/index.js';

// Mock fetch globally
const mockFetch = jest.fn() as jest.MockedFunction<typeof fetch>;
global.fetch = mockFetch;

describe('Home Assistant Integration', () => {
    describe('HassWebSocketClient', () => {
        const token = 'test_token';
        let server: WebSocketServer;
        let client: HassWebSocketClient;
        let received: any[];

        // A local server that speaks Home Assistant's auth handshake.
        beforeEach(async () => {
            received = [];
            server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
            server.on('connection', socket => {
                socket.send(JSON.stringify({ type: 'auth_required' }));
                socket.on('message', data => {
                    const message = JSON.parse(String(data));
                    received.push(message);
                    if (message.type === 'auth') {
                        socket.send(JSON.stringify({ type: message.access_token === token ? 'auth_ok' : 'auth_invalid' }));
                    } else if (message.type === 'subscribe_events') {
                        socket.send(JSON.stringify({ id: message.id, type: 'event', event: { data: { entity_id: 'light.desk' } } }));
                    }
                });
            });
            await new Promise(resolve => server.once('listening', resolve));
            client = createClient(token);
        });

        afterEach(async () => {
            client.disconnect();
            server.clients.forEach(socket => socket.terminate());
            await new Promise(resolve => server.close(resolve));
        });

        function createClient(accessToken: string) {
            const { port } = server.address() as AddressInfo;
            return new HassWebSocketClient(`ws://127.0.0.1:${port}`, accessToken, { autoReconnect: false });
        }

        it('should connect and authenticate successfully', async () => {
            await client.connect();
            expect(received).toEqual([{ type: 'auth', access_token: token }]);
        });

        it('should reject when authentication fails', async () => {
            client = createClient('wrong');
            await expect(client.connect()).rejects.toThrow('Authentication failed');
        });

        it('should reject when the connection fails', async () => {
            client = new HassWebSocketClient('ws://127.0.0.1:1', token, { autoReconnect: false });
            await expect(client.connect()).rejects.toThrow('ECONNREFUSED');
        });

        it('should emit an error for messages it cannot parse', async () => {
            await client.connect();
            const error = new Promise(resolve => client.once('error', resolve));
            server.clients.forEach(socket => socket.send('invalid json'));
            expect(await error).toEqual(new Error('Failed to parse message'));
        });

        it('should deliver subscribed events to the callback', async () => {
            await client.connect();
            const event = await new Promise(resolve => client.subscribeEvents(resolve, 'state_changed'));
            expect(event).toEqual({ entity_id: 'light.desk' });
        });
    });

    describe('HassInstanceImpl', () => {
        let instance: any;
        const mockBaseUrl = 'http://localhost:8123';
        const mockToken = 'test_token';

        beforeEach(async () => {
            const { HassInstanceImpl } = await import('../../src/hass/index.js');
            instance = new HassInstanceImpl(mockBaseUrl, mockToken);
            mockFetch.mockClear();
        });

        it('should create an instance with the provided URL and token', () => {
            expect(instance.baseUrl).toBe(mockBaseUrl);
            expect(instance.token).toBe(mockToken);
        });

        it('should fetch states successfully', async () => {
            const mockStates = [
                {
                    entity_id: 'light.living_room',
                    state: 'on',
                    attributes: {}
                }
            ];

            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: async () => mockStates
            } as Response);

            const states = await instance.fetchStates();
            expect(states).toEqual(mockStates);
            expect(mockFetch).toHaveBeenCalledWith(
                `${mockBaseUrl}/api/states`,
                expect.objectContaining({
                    headers: {
                        Authorization: `Bearer ${mockToken}`,
                        'Content-Type': 'application/json'
                    }
                })
            );
        });

        it('should fetch single entity state successfully', async () => {
            const mockState = {
                entity_id: 'light.living_room',
                state: 'on',
                attributes: {}
            };

            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: async () => mockState
            } as Response);

            const state = await instance.fetchState('light.living_room');
            expect(state).toEqual(mockState);
            expect(mockFetch).toHaveBeenCalledWith(
                `${mockBaseUrl}/api/states/light.living_room`,
                expect.objectContaining({
                    headers: {
                        Authorization: `Bearer ${mockToken}`,
                        'Content-Type': 'application/json'
                    }
                })
            );
        });

        it('should call service successfully', async () => {
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: async () => ({})
            } as Response);

            await instance.callService('light', 'turn_on', { entity_id: 'light.living_room' });
            expect(mockFetch).toHaveBeenCalledWith(
                `${mockBaseUrl}/api/services/light/turn_on`,
                expect.objectContaining({
                    method: 'POST',
                    headers: {
                        Authorization: `Bearer ${mockToken}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({ entity_id: 'light.living_room' })
                })
            );
        });
    });
});
