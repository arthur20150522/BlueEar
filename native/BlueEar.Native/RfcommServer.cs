using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;

namespace BlueEar.Native;

internal sealed class RfcommServer : IAsyncDisposable
{
    private static readonly Guid ServiceId = new("84a54ca3-1951-42ec-9d24-9b7e7c6d5369");
    private const int BluetoothFamily = 32;
    private const int RfcommProtocol = 3;
    private const int RequireAuthentication = unchecked((int)0x80000001);
    private const int RequireEncryption = 2;
    private const int RegisterService = 0;
    private const int DeleteService = 2;
    private const int BluetoothNamespace = 16;
    private const int MaxClients = 8;

    private readonly object _gate = new();
    private readonly CancellationTokenSource _stopping = new();
    private readonly ConcurrentDictionary<NetworkStream, Task> _clients = new();
    private Task? _listenerTask;
    private bool _disposed;

    internal bool IsAvailable
    {
        get
        {
            uint size = sizeof(uint);
            nint find = BluetoothFindFirstRadio(ref size, out nint radio);
            if (find == 0)
                return false;
            CloseHandle(radio);
            BluetoothFindRadioClose(find);
            return true;
        }
    }

    internal bool IsListening
    {
        get
        {
            lock (_gate)
            {
                return _listenerTask is { IsCompleted: false };
            }
        }
    }

    internal Task StartAsync(
        Func<Stream, CancellationToken, Task> accept,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (_listenerTask is { IsCompleted: false })
                return Task.CompletedTask;

            var listener = BindListener(out var address);
            _listenerTask = ListenAsync(listener, address, accept);
            return Task.CompletedTask;
        }
    }

    private static Socket BindListener(out BluetoothAddress address)
    {
        var listener = new Socket((AddressFamily)BluetoothFamily, SocketType.Stream, (ProtocolType)RfcommProtocol);
        try
        {
            uint on = 1;
            Check(SetSocketOption(listener.SafeHandle, RfcommProtocol, RequireAuthentication, ref on, sizeof(uint)));
            Check(SetSocketOption(listener.SafeHandle, RfcommProtocol, RequireEncryption, ref on, sizeof(uint)));
            listener.Bind(new BluetoothEndPoint(new BluetoothAddress { Family = BluetoothFamily, Port = uint.MaxValue }));
            address = ((BluetoothEndPoint)listener.LocalEndPoint!).Address;
            listener.Blocking = false;
            listener.Listen(MaxClients);
            Check(Advertise(address, RegisterService));
            return listener;
        }
        catch
        {
            listener.Dispose();
            throw;
        }
    }

    private async Task ListenAsync(
        Socket listener,
        BluetoothAddress address,
        Func<Stream, CancellationToken, Task> accept)
    {
        CancellationToken cancellationToken = _stopping.Token;
        try
        {
            while (!cancellationToken.IsCancellationRequested)
            {
                Socket socket;
                try
                {
                    socket = listener.Accept();
                }
                catch (SocketException exception) when (exception.SocketErrorCode is SocketError.WouldBlock or
                                                                                     SocketError.HostDown or
                                                                                     SocketError.ConnectionReset)
                {
                    await Task.Delay(80, cancellationToken);
                    continue;
                }

                if (_clients.Count >= MaxClients || cancellationToken.IsCancellationRequested)
                {
                    socket.Dispose();
                    continue;
                }

                var stream = CreateStream(socket);
                if (stream is null)
                    continue;
                var handling = HandleClientAsync(stream, accept, cancellationToken);
                _clients.TryAdd(stream, handling);
                _ = handling.ContinueWith(
                    completed => _clients.TryRemove(stream, out _),
                    CancellationToken.None,
                    TaskContinuationOptions.ExecuteSynchronously,
                    TaskScheduler.Default);
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
        }
        catch (SocketException exception)
        {
            Console.Error.WriteLine($"RFCOMM listener stopped: {exception.SocketErrorCode}");
        }
        finally
        {
            Advertise(address, DeleteService);
            listener.Dispose();
        }
    }

    private static NetworkStream? CreateStream(Socket socket)
    {
        try
        {
            socket.Blocking = true;
            return new NetworkStream(socket, true);
        }
        catch (Exception exception) when (exception is SocketException or IOException or ArgumentException or NotSupportedException)
        {
            socket.Dispose();
            Console.Error.WriteLine($"RFCOMM socket rejected: {exception.GetType().Name}");
            return null;
        }
    }

    private static async Task HandleClientAsync(
        NetworkStream stream,
        Func<Stream, CancellationToken, Task> accept,
        CancellationToken cancellationToken)
    {
        using (stream)
        {
            try
            {
                await accept(stream, cancellationToken);
            }
            catch (Exception exception) when (exception is IOException or SocketException or ObjectDisposedException or OperationCanceledException)
            {
            }
            catch (Exception exception)
            {
                Console.Error.WriteLine($"RFCOMM session closed: {exception.GetType().Name}");
            }
        }
    }

    private static unsafe int Advertise(BluetoothAddress address, int operation)
    {
        Guid id = ServiceId;
        fixed (char* serviceName = "BlueEar Audio")
        {
            var socketAddress = new NativeSocketAddress
            {
                Address = (nint)(&address),
                Length = sizeof(BluetoothAddress),
            };
            var addresses = new AddressInfo
            {
                Local = socketAddress,
                Remote = socketAddress,
                SocketType = (int)SocketType.Stream,
                Protocol = RfcommProtocol,
            };
            var query = new ServiceQuery
            {
                Size = sizeof(ServiceQuery),
                ServiceInstanceName = (nint)serviceName,
                ServiceClass = (nint)(&id),
                Namespace = BluetoothNamespace,
                AddressCount = 1,
                Addresses = (nint)(&addresses),
            };
            return WSASetService(ref query, operation, 0);
        }
    }

    private static void Check(int result)
    {
        if (result != 0)
            throw new SocketException(WSAGetLastError());
    }

    public async ValueTask DisposeAsync()
    {
        Task? listener;
        lock (_gate)
        {
            if (_disposed)
                return;
            _disposed = true;
            _stopping.Cancel();
            listener = _listenerTask;
        }

        if (listener is not null)
            await listener;
        var clients = _clients.ToArray();
        foreach (var client in clients)
            client.Key.Dispose();
        await Task.WhenAll(clients.Select(client => client.Value));
        _stopping.Dispose();
    }

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    private struct BluetoothAddress
    {
        internal ushort Family;
        internal ulong Address;
        internal Guid Service;
        internal uint Port;
    }

    // Keeping the address family in an EndPoint lets .NET correctly mark an accepted RFCOMM socket connected.
    private sealed class BluetoothEndPoint(BluetoothAddress address) : EndPoint
    {
        private static readonly int AddressSize = Marshal.SizeOf<BluetoothAddress>();

        internal BluetoothAddress Address => address;
        public override AddressFamily AddressFamily => (AddressFamily)BluetoothFamily;

        public override SocketAddress Serialize()
        {
            var serialized = new SocketAddress(AddressFamily, AddressSize);
            MemoryMarshal.Write(serialized.Buffer.Span, in address);
            return serialized;
        }

        public override EndPoint Create(SocketAddress socketAddress)
        {
            if (socketAddress.Family != AddressFamily || socketAddress.Size < AddressSize)
                throw new ArgumentException("Invalid RFCOMM socket address.", nameof(socketAddress));
            return new BluetoothEndPoint(MemoryMarshal.Read<BluetoothAddress>(socketAddress.Buffer.Span));
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct NativeSocketAddress
    {
        internal nint Address;
        internal int Length;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct AddressInfo
    {
        internal NativeSocketAddress Local;
        internal NativeSocketAddress Remote;
        internal int SocketType;
        internal int Protocol;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ServiceQuery
    {
        internal int Size;
        internal nint ServiceInstanceName;
        internal nint ServiceClass;
        internal nint Version;
        internal nint Comment;
        internal int Namespace;
        internal nint NamespaceProvider;
        internal nint Context;
        internal int ProtocolCount;
        internal nint Protocols;
        internal nint Query;
        internal int AddressCount;
        internal nint Addresses;
        internal int OutputFlags;
        internal nint Blob;
    }

    [DllImport("bthprops.cpl", ExactSpelling = true, SetLastError = true)]
    private static extern nint BluetoothFindFirstRadio(ref uint parameters, out nint radio);

    [DllImport("bthprops.cpl", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool BluetoothFindRadioClose(nint finder);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(nint handle);

    [DllImport("ws2_32.dll", ExactSpelling = true)]
    private static extern int WSAGetLastError();

    [DllImport("ws2_32.dll", EntryPoint = "setsockopt", ExactSpelling = true)]
    private static extern int SetSocketOption(SafeSocketHandle socket, int level, int name, ref uint value, int size);

    [DllImport("ws2_32.dll", EntryPoint = "WSASetServiceW", ExactSpelling = true)]
    private static extern int WSASetService(ref ServiceQuery query, int operation, int flags);
}
