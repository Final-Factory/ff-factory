// Removes empty folders their owner may not list (w11194, machine/shutFolders.ts), for the Windows daemon; built by
// machine/csHelper.ts with the .NET Framework's csc (C# 5). Python's private temp folders can end up open to SYSTEM and the
// administrators only. RemoveDirectory, which node, .NET and cmd use, opens the folder with more rights than DELETE and is
// refused; opening it for DELETE alone, which full rights on the parent folder give, is not. Removing changes no permission.
// The file system refuses to remove a folder that holds anything, and says so: only status 0 means the folder was empty and is
// removed. FILE_DIRECTORY_FILE: a file is refused. OBJ_DONT_REPARSE, and no FILE_OPEN_REPARSE_POINT: a path with a junction or
// link anywhere in it, its last part too, is refused, not followed and not removed.
// `read` (lothsahn's yes, 2026-12-25): gives this account the right to read each path, a folder or a file, and nothing more: one
// entry added to its own list of rights, all others kept as they are, none of it inherited by what is inside. Only where this
// account is the owner, no entry denies anybody anything (a lock set on purpose), and a file has no second name elsewhere.
// `full` (lothsahn's yes, 2026-12-25): the same with full rights, for what the clean-up has judged and is deleting. Only where this
// account is refused what a delete needs: what it may remove already is left as it is. node's delete of a file asks for its
// attributes too, so the right to remove what is in its folder is not enough (measured); nor is that right given, since it would
// remove what is in the folder and locked on purpose. Each entry is judged by its own list.
// Usage: ffshutfolder.exe [read|full]   with one full path a line on stdin, UTF-8; answers one status a line, in the same order
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

static class FfShutFolder
{
    [StructLayout(LayoutKind.Sequential)]
    struct UNICODE_STRING { public ushort Length; public ushort MaximumLength; public IntPtr Buffer; }
    [StructLayout(LayoutKind.Sequential)]
    struct OBJECT_ATTRIBUTES { public int Length; public IntPtr RootDirectory; public IntPtr ObjectName; public uint Attributes; public IntPtr SecurityDescriptor; public IntPtr SecurityQualityOfService; }

    [StructLayout(LayoutKind.Sequential)]
    struct IO_STATUS_BLOCK { public IntPtr Status; public IntPtr Information; }

    [DllImport("ntdll.dll")]
    static extern int NtOpenFile(out IntPtr handle, uint access, ref OBJECT_ATTRIBUTES attributes, out IO_STATUS_BLOCK io, uint share, uint options);
    [DllImport("ntdll.dll")]
    static extern int NtSetInformationFile(IntPtr handle, out IO_STATUS_BLOCK io, ref byte information, int length, int kind);
    [DllImport("ntdll.dll")]
    static extern int NtClose(IntPtr handle);

    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    struct BY_HANDLE_FILE_INFORMATION { public uint Attributes; public long Created; public long Accessed; public long Written; public uint Volume; public uint SizeHigh; public uint SizeLow; public uint Links; public uint IndexHigh; public uint IndexLow; }
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandle(IntPtr handle, out BY_HANDLE_FILE_INFORMATION information);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool GetKernelObjectSecurity(IntPtr handle, uint what, byte[] descriptor, int length, out int needed);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool SetKernelObjectSecurity(IntPtr handle, uint what, byte[] descriptor);

    const int NOT_A_DIRECTORY = unchecked((int)0xC0000103);
    const int ACCESS_DENIED = unchecked((int)0xC0000022);
    const uint OWNER = 1;
    const uint DACL = 4;
    const uint READ_CONTROL = 0x20000;
    const uint WRITE_DAC = 0x40000;
    const uint FILE_READ_ATTRIBUTES = 0x80;
    const uint FILE_OPEN_FOR_BACKUP_INTENT = 0x4000;
    const uint ATTRIBUTE_DIRECTORY = 0x10;
    const int READ = 0x120089; // FILE_GENERIC_READ
    const int READ_FOLDER = 0x1200A9; // and to pass through it
    // Full rights but one, FILE_DELETE_CHILD: with it a folder's entries go whatever their own lists say, one locked on purpose too.
    const int FULL = 0x1F01BF;
    const uint REMOVE_IT = 0x10180; // DELETE, FILE_READ_ATTRIBUTES, FILE_WRITE_ATTRIBUTES
    const uint EMPTY_IT = 0x100A1; // DELETE, and in it: list, pass through; and FILE_READ_ATTRIBUTES

    const uint DELETE = 0x10000;
    const uint SHARE_ALL = 7;
    const uint FILE_DIRECTORY_FILE = 1;
    const int FileDispositionInformation = 13;
    const int FileDispositionInformationEx = 64;
    const byte DELETE_THIS_NAME = 0x13; // DELETE, POSIX_SEMANTICS, IGNORE_READONLY_ATTRIBUTE: the attribute is the other names' too (it asks for FILE_WRITE_ATTRIBUTES, measured)
    const uint OBJ_CASE_INSENSITIVE = 0x40;
    const uint OBJ_DONT_REPARSE = 0x1000;

    static int Open(string path, uint access, uint options, out IntPtr handle)
    {
        string name = @"\??\" + path;
        UNICODE_STRING u = new UNICODE_STRING();
        u.Length = checked((ushort)(name.Length * 2));
        u.MaximumLength = checked((ushort)(name.Length * 2 + 2));
        u.Buffer = Marshal.StringToHGlobalUni(name);
        IntPtr at = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UNICODE_STRING)));
        try
        {
            Marshal.StructureToPtr(u, at, false);
            OBJECT_ATTRIBUTES o = new OBJECT_ATTRIBUTES();
            o.Length = Marshal.SizeOf(typeof(OBJECT_ATTRIBUTES));
            o.ObjectName = at;
            o.Attributes = OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE;
            IO_STATUS_BLOCK io;
            return NtOpenFile(out handle, access, ref o, out io, SHARE_ALL, options);
        }
        finally
        {
            Marshal.FreeHGlobal(at);
            Marshal.FreeHGlobal(u.Buffer);
        }
    }

    static int Remove(string path)
    {
        IntPtr handle;
        int status = Open(path, DELETE, FILE_DIRECTORY_FILE, out handle);
        if (status != 0) return status;
        IO_STATUS_BLOCK io;
        byte delete = 1;
        status = NtSetInformationFile(handle, out io, ref delete, 1, FileDispositionInformation);
        int closed = NtClose(handle);
        return status != 0 ? status : closed;
    }

    static string Hex(int status) { return "0x" + status.ToString("X8"); }

    // Every check and the change are on the one open handle, so nothing can be put in its place between them.
    // With `name`, a file with more names than one loses this one: its rights are given for the open alone and put back before the
    // delete, since they and the content are the other names' too.
    static string Let(string path, WindowsIdentity me, bool full, bool name)
    {
        IntPtr handle;
        int status;
        if (full)
        {
            status = Open(path, REMOVE_IT, 0, out handle);
            if (status == 0)
            {
                NtClose(handle);
                status = Open(path, EMPTY_IT, FILE_DIRECTORY_FILE, out handle);
                if (status == 0) NtClose(handle);
                if (status == 0 || status == NOT_A_DIRECTORY) return "has-it";
            }
            if (status != ACCESS_DENIED) return Hex(status);
        }
        status = Open(path, READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES, FILE_OPEN_FOR_BACKUP_INTENT, out handle);
        if (status != 0) return Hex(status);
        try
        {
            BY_HANDLE_FILE_INFORMATION info;
            if (!GetFileInformationByHandle(handle, out info)) return "error " + Marshal.GetLastWin32Error();
            bool folder = (info.Attributes & ATTRIBUTE_DIRECTORY) != 0;
            if (name && (folder || info.Links < 2)) return "not-linked";
            if (!folder && !name && info.Links != 1) return "linked";
            int size;
            GetKernelObjectSecurity(handle, OWNER | DACL, null, 0, out size);
            byte[] bytes = new byte[size];
            if (size == 0 || !GetKernelObjectSecurity(handle, OWNER | DACL, bytes, size, out size)) return "error " + Marshal.GetLastWin32Error();
            RawSecurityDescriptor sd = new RawSecurityDescriptor(bytes, 0);
            // An elevated process owns what it makes as the administrators.
            if (sd.Owner == null || !(sd.Owner.Equals(me.User) || sd.Owner.Equals(me.Owner))) return "not-owner";
            RawAcl acl = sd.DiscretionaryAcl;
            if (acl == null) return "no-list";
            byte[] was = (byte[])bytes.Clone();
            int mask = name ? (int)REMOVE_IT : full ? FULL : folder ? READ_FOLDER : READ;
            int at = acl.Count;
            for (int i = 0; i < acl.Count; i++)
            {
                CommonAce ace = acl[i] as CommonAce;
                if (ace == null || ace.AceQualifier != AceQualifier.AccessAllowed || ace.IsCallback) return "locked-on-purpose";
                if (ace.SecurityIdentifier.Equals(me.User) && (ace.AceFlags & AceFlags.InheritOnly) == 0 && (ace.AccessMask & mask) == mask) return "has-it";
                if (at == acl.Count && ace.IsInherited) at = i; // its own entries come before those from above
            }
            acl.InsertAce(at, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, mask, me.User, false, null));
            sd.DiscretionaryAcl = acl;
            // Else the file system forgets that the entries from above are from above.
            if ((sd.ControlFlags & ControlFlags.DiscretionaryAclAutoInherited) != 0) sd.SetFlags(sd.ControlFlags | ControlFlags.DiscretionaryAclAutoInheritRequired);
            bytes = new byte[sd.BinaryLength];
            sd.GetBinaryForm(bytes, 0);
            if (name) return Unlink(path, handle, info, bytes, was);
            return SetKernelObjectSecurity(handle, DACL, bytes) ? "granted" : "error " + Marshal.GetLastWin32Error();
        }
        finally { NtClose(handle); }
    }

    static string Unlink(string path, IntPtr file, BY_HANDLE_FILE_INFORMATION info, byte[] open, byte[] was)
    {
        RawSecurityDescriptor back = new RawSecurityDescriptor(was, 0);
        if ((back.ControlFlags & ControlFlags.DiscretionaryAclAutoInherited) != 0) back.SetFlags(back.ControlFlags | ControlFlags.DiscretionaryAclAutoInheritRequired);
        was = new byte[back.BinaryLength];
        back.GetBinaryForm(was, 0);
        IntPtr handle = IntPtr.Zero;
        int status;
        bool restored = false;
        try
        {
            if (!SetKernelObjectSecurity(file, DACL, open)) return "error " + Marshal.GetLastWin32Error();
            status = Open(path, REMOVE_IT, 0, out handle);
        }
        finally { restored = SetKernelObjectSecurity(file, DACL, was); }
        if (status != 0) return Hex(status);
        try
        {
            if (!restored) return "not-put-back";
            BY_HANDLE_FILE_INFORMATION now;
            if (!GetFileInformationByHandle(handle, out now)) return "error " + Marshal.GetLastWin32Error();
            if (now.Volume != info.Volume || now.IndexHigh != info.IndexHigh || now.IndexLow != info.IndexLow || now.Links < 2) return "changed";
            IO_STATUS_BLOCK io;
            byte[] how = new byte[] { DELETE_THIS_NAME, 0, 0, 0 };
            status = NtSetInformationFile(handle, out io, ref how[0], how.Length, FileDispositionInformationEx);
            return status == 0 ? "gone" : Hex(status);
        }
        finally { NtClose(handle); }
    }

    static int Main(string[] args)
    {
        bool read = args.Length == 1 && args[0] == "read";
        bool full = args.Length == 1 && args[0] == "full";
        bool name = args.Length == 1 && args[0] == "name";
        if (args.Length != 0 && !read && !full && !name) return 2;
        WindowsIdentity me = WindowsIdentity.GetCurrent();
        TextReader input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
        TextWriter output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
        string line;
        while ((line = input.ReadLine()) != null)
        {
            if (line.Length < 4 || line[1] != ':' || line[2] != '\\') { output.WriteLine("not-a-full-path"); continue; }
            string said;
            try { said = read || full || name ? Let(line, me, full, name) : Hex(Remove(line)); }
            catch (Exception e) { said = e.GetType().Name; }
            output.WriteLine(said);
        }
        output.Flush();
        return 0;
    }
}
